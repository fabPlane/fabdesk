// One WKWebView inside the Blood window, for the views Blood cannot draw. `web.blood` declares
// these calls. Everything runs on the main thread, which is the thread the window loop polls on.
// That loop has no autorelease pool, so each call brings its own. Without one, a closed web view was never
// freed and its process kept running.
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

@interface FabWeb : NSObject <WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate>
@property(nonatomic, strong) WKWebView *view;
@property(nonatomic, strong) NSURL *page;
@property(nonatomic, strong) NSMutableArray<NSData *> *inbox;
@property(nonatomic) int captured; // 0 none or pending, 1 written, 2 failed
@end

static FabWeb *g_web;

static NSString *text_of(const uint8_t *bytes, size_t len) {
    return [[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding];
}

/// The page may only ever be the one it was opened with. Web links go to the user's browser.
static void open_outside(NSURL *url) {
    NSString *scheme = url.scheme.lowercaseString;
    if ([scheme isEqualToString:@"https"] || [scheme isEqualToString:@"http"]) [NSWorkspace.sharedWorkspace openURL:url];
}

@implementation FabWeb
- (void)push:(NSString *)message {
    NSData *data = [message dataUsingEncoding:NSUTF8StringEncoding];
    if (data && self.inbox.count < 256) [self.inbox addObject:data];
}
- (void)fail:(NSString *)why {
    NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"type": @"error", @"message": why ?: @"unknown"} options:0 error:nil];
    if (json) [self.inbox addObject:json];
}
- (BOOL)isPage:(NSURL *)url {
    return [url.scheme isEqual:self.page.scheme] && [url.host isEqual:self.page.host]
        && (url.port == self.page.port || [url.port isEqual:self.page.port]);
}
- (void)userContentController:(WKUserContentController *)c didReceiveScriptMessage:(WKScriptMessage *)m {
    // A frame inside the page, such as the CAD viewer, cannot steer the window.
    if (m.frameInfo.isMainFrame && [m.body isKindOfClass:NSString.class]) [self push:m.body];
}
- (void)webView:(WKWebView *)v decidePolicyForNavigationAction:(WKNavigationAction *)a decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    if (a.targetFrame && !a.targetFrame.isMainFrame) { decide(WKNavigationActionPolicyAllow); return; }
    if (a.targetFrame && [self isPage:a.request.URL]) { decide(WKNavigationActionPolicyAllow); return; }
    if (a.navigationType == WKNavigationTypeLinkActivated) open_outside(a.request.URL);
    decide(WKNavigationActionPolicyCancel);
}
- (WKWebView *)webView:(WKWebView *)v createWebViewWithConfiguration:(WKWebViewConfiguration *)c forNavigationAction:(WKNavigationAction *)a windowFeatures:(WKWindowFeatures *)f {
    open_outside(a.request.URL);
    return nil;
}
- (void)webView:(WKWebView *)v runOpenPanelWithParameters:(WKOpenPanelParameters *)p initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(NSArray<NSURL *> *))done {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowsMultipleSelection = p.allowsMultipleSelection;
    panel.canChooseDirectories = p.allowsDirectories;
    [panel beginSheetModalForWindow:v.window completionHandler:^(NSModalResponse r) { done(r == NSModalResponseOK ? panel.URLs : nil); }];
}
- (void)webView:(WKWebView *)v didFailProvisionalNavigation:(WKNavigation *)n withError:(NSError *)e { [self fail:e.localizedDescription]; }
- (void)webView:(WKWebView *)v didFailNavigation:(WKNavigation *)n withError:(NSError *)e { [self fail:e.localizedDescription]; }
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)v { [self fail:@"The web view stopped and was reloaded."]; [v reload]; }
@end

static NSWindow *blood_window(void) {
    for (NSWindow *w in NSApp.windows) if (w.isVisible && w.contentView.subviews.count > 0 && !w.sheetParent) return w;
    return nil;
}

/// Starts loading `page` in a hidden web view. `boot` is a JSON object the page finds in
/// `window.__fabBoot`, so the core's token is never part of an address. Returns 0 with no window.
uint32_t fabweb_open(const uint8_t *page, size_t page_len, const uint8_t *boot, size_t boot_len) {
    @autoreleasepool {
        NSWindow *window = blood_window();
        NSURL *url = [NSURL URLWithString:text_of(page, page_len)];
        if (g_web || !window || !url) return 0;
        FabWeb *web = [FabWeb new];
        web.page = url;
        web.inbox = [NSMutableArray new];
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        NSString *script = [NSString stringWithFormat:@"window.__fabBoot=%@;", text_of(boot, boot_len)];
        [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:script injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
        [config.userContentController addScriptMessageHandler:web name:@"fab"];
        WKWebView *view = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 800, 600) configuration:config];
        view.navigationDelegate = web;
        view.UIDelegate = web;
        view.hidden = YES;
        view.underPageBackgroundColor = [NSColor colorWithSRGBRed:0x15 / 255.0 green:0x1b / 255.0 blue:0x1b / 255.0 alpha:1];
        // The edges around the slot are fixed, so this follows a live resize between Blood's frames.
        view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        if (NSProcessInfo.processInfo.environment[@"FABCHAT_INSPECT"]) view.inspectable = YES;
        web.view = view;
        [window.contentView addSubview:view];
        [view loadRequest:[NSURLRequest requestWithURL:url]];
        g_web = web;
        return 1;
    }
}

/// Puts the view over the slot Blood laid out, in points from the window's top left.
void fabweb_place(float x, float y, float w, float h, uint32_t visible) {
    @autoreleasepool {
        WKWebView *view = g_web.view;
        if (!view) return;
        if (!visible) {
            if (view.isHidden) return;
            // Keys must go back to Blood, or typing would land in a view nobody can see.
            NSResponder *first = view.window.firstResponder;
            if ([first isKindOfClass:NSView.class] && [(NSView *)first isDescendantOf:view]) {
                NSView *metal = nil;
                for (NSView *v in view.superview.subviews) if ([v isKindOfClass:NSClassFromString(@"UiMetalView")]) metal = v;
                [view.window makeFirstResponder:metal];
            }
            view.hidden = YES;
            return;
        }
        NSRect frame = NSMakeRect(x, NSHeight(view.superview.bounds) - y - h, w, h);
        if (!NSEqualRects(frame, view.frame)) view.frame = frame;
        if (view.isHidden) view.hidden = NO;
    }
}

void fabweb_eval(const uint8_t *js, size_t len) {
    @autoreleasepool {
        [g_web.view evaluateJavaScript:text_of(js, len) completionHandler:^(id _, NSError *e) {
            if (e) [g_web fail:e.localizedDescription];
        }];
    }
}

/// Draws an SVG, such as KiCad's board drawing, as a PNG up to 1672 pixels wide: Blood reads no SVG.
/// macOS draws it, without loading anything the file links to. Returns the PNG's length, or 0.
uint64_t fabweb_svg(const uint8_t *src, size_t len, uint8_t *out, size_t cap) {
    @autoreleasepool {
        NSImage *image = [[NSImage alloc] initWithData:[NSData dataWithBytes:src length:len]];
        NSSize size = image.size;
        if (!(size.width >= 1 && size.height >= 1)) return 0;
        double k = MIN(1672 / size.width, 1200 / size.height);
        NSInteger w = MAX(1, lround(size.width * k)), h = MAX(1, lround(size.height * k));
        NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:w pixelsHigh:h bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        if (!rep) return 0;
        [NSGraphicsContext saveGraphicsState];
        NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
        [image drawInRect:NSMakeRect(0, 0, w, h)];
        [NSGraphicsContext restoreGraphicsState];
        NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (png.length == 0 || png.length > cap) return 0;
        memcpy(out, png.bytes, png.length);
        return png.length;
    }
}

/// Copies the next message from the page and returns its length, or 0 when there is none.
uint64_t fabweb_poll(uint8_t *out, size_t cap) {
    @autoreleasepool {
        while (g_web.inbox.count > 0) {
            NSData *next = g_web.inbox.firstObject;
            [g_web.inbox removeObjectAtIndex:0];
            if (next.length == 0 || next.length > cap) continue;
            memcpy(out, next.bytes, next.length);
            return next.length;
        }
        return 0;
    }
}

void fabweb_close(void) {
    @autoreleasepool {
        [g_web.view.configuration.userContentController removeScriptMessageHandlerForName:@"fab"];
        [g_web.view stopLoading];
        [g_web.view removeFromSuperview];
        g_web = nil;
    }
}

/// For README pictures. Blood's screenshot holds only what Blood drew, so this lays a snapshot of
/// the web view over it at the same place. Poll `fabweb_captured` for the result.
void fabweb_capture(const uint8_t *base, size_t base_len, const uint8_t *out, size_t out_len) {
    @autoreleasepool {
        NSString *from = text_of(base, base_len), *to = text_of(out, out_len);
        FabWeb *web = g_web;
        WKWebView *view = web.view;
        if (!view) return;
        web.captured = 0;
        NSRect at = view.frame, whole = view.superview.bounds;
        BOOL hidden = view.isHidden;
        void (^finish)(NSImage *) = ^(NSImage *shot) {
            NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:[NSData dataWithContentsOfFile:from]];
            if (!rep || (!hidden && !shot)) { web.captured = 2; return; }
            NSBitmapImageRep *canvas = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:rep.pixelsWide pixelsHigh:rep.pixelsHigh bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
            canvas.size = whole.size;
            [NSGraphicsContext saveGraphicsState];
            NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:canvas];
            [rep drawInRect:whole];
            if (!hidden) [shot drawInRect:at];
            [NSGraphicsContext restoreGraphicsState];
            NSData *png = [canvas representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
            web.captured = [png writeToFile:to atomically:YES] ? 1 : 2;
        };
        if (hidden) { finish(nil); return; }
        [view takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *shot, NSError *e) { finish(shot); }];
    }
}

uint32_t fabweb_captured(void) { return (uint32_t)g_web.captured; }

/// Moves the window to the screen with the most pixels to the point, for measurements.
void fabweb_sharpest(void) {
    @autoreleasepool {
        NSWindow *window = blood_window();
        NSScreen *best = window.screen;
        for (NSScreen *s in NSScreen.screens) if (s.backingScaleFactor > best.backingScaleFactor) best = s;
        if (window && best != window.screen) [window setFrameOrigin:NSMakePoint(NSMidX(best.visibleFrame) - NSWidth(window.frame) / 2, NSMidY(best.visibleFrame) - NSHeight(window.frame) / 2)];
    }
}
