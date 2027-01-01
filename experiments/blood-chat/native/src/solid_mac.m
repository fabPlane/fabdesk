// Draws the 3D board with Metal, into a texture that Blood shows as an image. `solid.blood` declares these calls.
// The board is a GLB that `kicad-cli` exports once. Its parts are joined into one buffer with one draw for each
// colour, so turning the board only changes the camera. Drawing runs on the main thread, reading the file does not.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <simd/simd.h>
#include <malloc/malloc.h>

typedef struct { MTLPackedFloat3 at; uint32_t normal; } Vertex;
typedef struct { simd_float4 color; float metal, rough; uint32_t start, count; } Paint;
typedef struct { simd_float4x4 clip, view; } Camera;

@interface FabModel : NSObject
@property(nonatomic, strong) id<MTLBuffer> vertices, indices;
@property(nonatomic, strong) NSData *paints;
@property(nonatomic) simd_float3 middle; // Of the bare board, in metres, as KiCad looks at it.
@property(nonatomic) float scale, reach; // To KiCad's own 3D units, and the farthest corner in them.
@end
@implementation FabModel
@end

static id<MTLDevice> g_device;
static id<MTLCommandQueue> g_queue;
static id<MTLRenderPipelineState> g_solid, g_clear;
static id<MTLDepthStencilState> g_write, g_keep;
static FabModel *g_model;
static id<MTLTexture> g_shown[3], g_color, g_depth;
static uint32_t g_next, g_state; // g_state: 0 nothing asked, 1 reading, 2 ready, 3 failed
static uint64_t g_ask;
static NSString *g_why = @"";

static NSString *const SHADER = @R"(
#include <metal_stdlib>
using namespace metal;
struct Vertex { packed_float3 at; uint normal; };
struct Paint { float4 color; float metal, rough; uint start, count; };
struct Camera { float4x4 clip, view; };
struct Spot { float4 at [[position]]; float3 eye, normal; };
vertex Spot place(uint i [[vertex_id]], const device Vertex *v [[buffer(0)]], constant Camera &c [[buffer(1)]]) {
    float3 n = unpack_snorm10a2_to_float(v[i].normal).xyz;
    float4 p = float4(float3(v[i].at), 1);
    return { c.clip * p, (c.view * p).xyz, (c.view * float4(n, 0)).xyz };
}
fragment float4 paint(Spot s [[stage_in]], constant Paint &p [[buffer(0)]], constant float &flat [[buffer(1)]]) {
    float3 n = normalize(s.normal), eye = flat > 0 ? float3(0, 0, 1) : normalize(-s.eye);
    if (dot(n, eye) < 0) n = -n; // KiCad's surfaces are thin sheets that show from both sides.
    // Soft light from everywhere, then two lamps that stay at the viewer's upper left and lower right.
    float3 key = normalize(float3(-1, 1.5, 2)), fill = normalize(float3(1, -.5, 1));
    float light = .5 + .1 * n.y + .78 * max(dot(n, key), 0.0) + .25 * max(dot(n, fill), 0.0);
    float shine = mix(90.0, 8.0, p.rough);
    float gloss = pow(max(dot(n, normalize(key + eye)), 0.0), shine) * mix(.35, .04, p.rough);
    float3 c = p.color.rgb * light + gloss * mix(float3(1), p.color.rgb * 2, p.metal);
    return float4(saturate(c) * p.color.a, p.color.a);
}
)";

static uint32_t failed(NSString *why) { g_why = why; g_state = 3; return 0; }

/// Blood draws with the system's default device, and a texture can only be shared on the same one.
static NSString *prepare(void) {
    if (g_solid) return nil;
    NSError *e = nil;
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    if (![device supportsFamily:MTLGPUFamilyApple2]) return @"This graphics card is not supported";
    id<MTLLibrary> lib = [device newLibraryWithSource:SHADER options:nil error:&e];
    if (!lib) return e.localizedDescription;
    MTLRenderPipelineDescriptor *d = [MTLRenderPipelineDescriptor new];
    d.vertexFunction = [lib newFunctionWithName:@"place"];
    d.fragmentFunction = [lib newFunctionWithName:@"paint"];
    d.rasterSampleCount = 4;
    d.depthAttachmentPixelFormat = MTLPixelFormatDepth32Float;
    MTLRenderPipelineColorAttachmentDescriptor *c = d.colorAttachments[0];
    c.pixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
    id<MTLRenderPipelineState> solid = [device newRenderPipelineStateWithDescriptor:d error:&e];
    c.blendingEnabled = YES;
    c.sourceRGBBlendFactor = c.sourceAlphaBlendFactor = MTLBlendFactorOne;
    c.destinationRGBBlendFactor = c.destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    id<MTLRenderPipelineState> clear = [device newRenderPipelineStateWithDescriptor:d error:&e];
    if (!solid || !clear) return e.localizedDescription;
    MTLDepthStencilDescriptor *z = [MTLDepthStencilDescriptor new];
    z.depthCompareFunction = MTLCompareFunctionLess;
    g_keep = [device newDepthStencilStateWithDescriptor:z];
    z.depthWriteEnabled = YES;
    g_write = [device newDepthStencilStateWithDescriptor:z];
    g_device = device; g_queue = [device newCommandQueue]; g_clear = clear; g_solid = solid;
    return nil;
}

static float number(id v, float other) { return [v isKindOfClass:NSNumber.class] ? [v floatValue] : other; }
static NSArray *list(id v) { return [v isKindOfClass:NSArray.class] ? v : @[]; }
static NSDictionary *dict(id v) { return [v isKindOfClass:NSDictionary.class] ? v : @{}; }
static id at(NSArray *a, id ix) { return [ix isKindOfClass:NSNumber.class] && [ix unsignedIntegerValue] < a.count ? a[[ix unsignedIntegerValue]] : nil; }

/// The name KiCad gives the board's own surfaces starts with the file's, such as `model_PCB` and `model_soldermask`.
static NSString *board_name(NSArray *meshes) {
    for (id m in meshes.reverseObjectEnumerator) { NSString *n = dict(m)[@"name"]; if ([n isKindOfClass:NSString.class] && [n hasSuffix:@"_PCB"]) return [n substringToIndex:n.length - 3]; }
    return nil;
}
static BOOL is_surface(NSString *name, NSString *board) {
    if (!board || ![name isKindOfClass:NSString.class] || ![name hasPrefix:board]) return NO;
    return [@[@"PCB", @"copper", @"pad", @"via", @"silkscreen", @"soldermask"] containsObject:[name substringFromIndex:board.length]];
}
/// A screen colour as the amount of light it stands for.
static float linear(float v) { return v <= .04045f ? v / 12.92f : powf((v + .055f) / 1.055f, 2.4f); }

static simd_float4x4 node_matrix(NSDictionary *n) {
    NSArray *m = list(n[@"matrix"]), *t = list(n[@"translation"]), *r = list(n[@"rotation"]), *s = list(n[@"scale"]);
    simd_float4x4 out = matrix_identity_float4x4;
    if (m.count == 16) { for (int i = 0; i < 16; i++) out.columns[i / 4][i % 4] = number(m[i], 0); return out; }
    if (r.count == 4) out = simd_matrix4x4(simd_quaternion(number(r[0], 0), number(r[1], 0), number(r[2], 0), number(r[3], 1)));
    if (s.count == 3) for (int i = 0; i < 3; i++) out.columns[i] *= number(s[i], 1);
    if (t.count == 3) out.columns[3] = simd_make_float4(number(t[0], 0), number(t[1], 0), number(t[2], 0), 1);
    return out;
}

/// One list of numbers in the file, checked to lie inside it.
typedef struct { const uint8_t *from; size_t count, step; uint32_t type; } Run;
static Run run_of(NSDictionary *json, id ix, NSData *bin, NSString *shape) {
    Run none = {0};
    NSDictionary *a = dict(at(list(json[@"accessors"]), ix)), *v = dict(at(list(json[@"bufferViews"]), a[@"bufferView"]));
    if (!a.count || !v.count || a[@"sparse"] || ![a[@"type"] isEqual:shape]) return none;
    uint32_t type = [a[@"componentType"] unsignedIntValue];
    BOOL spot = [shape isEqual:@"VEC3"];
    size_t size = spot ? (type == 5126 ? 12 : 0) : type == 5125 ? 4 : type == 5123 ? 2 : type == 5121 ? 1 : 0;
    size_t count = [a[@"count"] unsignedLongValue], step = [v[@"byteStride"] unsignedLongValue] ?: size;
    size_t from = [v[@"byteOffset"] unsignedLongValue] + [a[@"byteOffset"] unsignedLongValue];
    if (!size || !count || count > 1u << 28 || step < size || step > 256 || from > bin.length || (count - 1) * step + size > bin.length - from) return none;
    return (Run){(const uint8_t *)bin.bytes + from, count, step, type};
}
static uint32_t index_at(Run r, size_t i) {
    const uint8_t *p = r.from + i * r.step;
    if (r.type == 5125) { uint32_t v; memcpy(&v, p, 4); return v; }
    if (r.type == 5123) { uint16_t v; memcpy(&v, p, 2); return v; }
    return *p;
}

static uint32_t packed_normal(simd_float3 n) {
    float l = simd_length(n);
    n = l > 0 ? n / l : simd_make_float3(0, 1, 0);
    uint32_t x = (uint32_t)(int32_t)lroundf(n.x * 511) & 1023, y = (uint32_t)(int32_t)lroundf(n.y * 511) & 1023, z = (uint32_t)(int32_t)lroundf(n.z * 511) & 1023;
    return x | y << 10 | z << 20;
}

typedef struct { simd_float4x4 to; NSUInteger mesh; } Place;

/// Reads the model and joins it. Returns nil and says why when it is not one.
static FabModel *read_model(NSString *path, NSString **why) {
    *why = @"The 3D model cannot be read";
    NSData *file = [NSData dataWithContentsOfFile:path options:NSDataReadingMappedAlways error:nil];
    uint32_t head[5];
    if (file.length < 28) return nil;
    memcpy(head, file.bytes, 20);
    if (head[0] != 0x46546C67 || head[1] != 2 || head[2] > file.length || head[4] != 0x4E4F534A || (uint64_t)head[3] + 28 > file.length) return nil;
    uint32_t tail[2];
    memcpy(tail, (const uint8_t *)file.bytes + 20 + head[3], 8);
    if (tail[1] != 0x004E4942 || (uint64_t)head[3] + 28 + tail[0] > file.length) return nil;
    NSDictionary *json = dict([NSJSONSerialization JSONObjectWithData:[NSData dataWithBytesNoCopy:(uint8_t *)file.bytes + 20 length:head[3] freeWhenDone:NO] options:0 error:nil]);
    NSData *bin = [NSData dataWithBytesNoCopy:(uint8_t *)file.bytes + 28 + head[3] length:tail[0] freeWhenDone:NO];
    NSArray *nodes = list(json[@"nodes"]), *meshes = list(json[@"meshes"]), *materials = list(json[@"materials"]);

    NSMutableData *places = [NSMutableData new], *walk = [NSMutableData new];
    for (id root in list(dict(at(list(json[@"scenes"]), json[@"scene"] ?: @0))[@"nodes"])) { Place p = {matrix_identity_float4x4, [root unsignedIntegerValue]}; [walk appendBytes:&p length:sizeof p]; }
    // A file whose nodes contain themselves would otherwise never end.
    for (NSUInteger seen = 0; walk.length; seen++) {
        if (seen > 1000000) return nil;
        Place p;
        memcpy(&p, (char *)walk.mutableBytes + walk.length - sizeof p, sizeof p);
        walk.length -= sizeof p;
        NSDictionary *n = dict(at(nodes, @(p.mesh)));
        simd_float4x4 to = simd_mul(p.to, node_matrix(n));
        for (id child in list(n[@"children"])) { Place q = {to, [child unsignedIntegerValue]}; [walk appendBytes:&q length:sizeof q]; }
        if ([n[@"mesh"] isKindOfClass:NSNumber.class] && [n[@"mesh"] unsignedIntegerValue] < meshes.count) { Place q = {to, [n[@"mesh"] unsignedIntegerValue]}; [places appendBytes:&q length:sizeof q]; }
    }
    NSString *board = board_name(meshes);
    const Place *all = places.bytes;
    NSUInteger count = places.length / sizeof(Place), paints = materials.count + 1;
    NSMutableData *paint_data = [NSMutableData dataWithLength:paints * sizeof(Paint)];
    Paint *paint = paint_data.mutableBytes;
    NSMutableIndexSet *surfaces = [NSMutableIndexSet new], *masks = [NSMutableIndexSet new];
    uint64_t points = 0, corners = 0;
    FabModel *made = nil;
    // First count, then fill.
    for (int fill = 0; fill < 2; fill++) {
        if (fill) {
            if (!corners || points > UINT32_MAX || corners > UINT32_MAX) { *why = @"The 3D model is empty or too large"; return nil; }
            uint32_t start = 0;
            for (NSUInteger i = 0; i < paints; i++) { paint[i].start = start; start += paint[i].count; paint[i].count = 0; }
        }
        if (fill) {
            made = [FabModel new];
            made.vertices = [g_device newBufferWithLength:points * sizeof(Vertex) options:MTLResourceStorageModeShared];
            made.indices = [g_device newBufferWithLength:corners * 4 options:MTLResourceStorageModeShared];
            if (!made.vertices || !made.indices) { *why = @"There is not enough memory for the 3D model"; return nil; }
        }
        simd_float3 lo = INFINITY, hi = -INFINITY, board_lo = INFINITY, board_hi = -INFINITY;
        uint32_t base = 0;
        for (NSUInteger i = 0; i < count; i++) @autoreleasepool {
            NSDictionary *mesh = dict(meshes[all[i].mesh]);
            BOOL surface = is_surface(mesh[@"name"], board), bare = surface && [mesh[@"name"] hasSuffix:@"_PCB"];
            simd_float3x3 turn = simd_matrix(all[i].to.columns[0].xyz, all[i].to.columns[1].xyz, all[i].to.columns[2].xyz);
            for (NSDictionary *part in list(mesh[@"primitives"])) {
                if (part[@"mode"] && [part[@"mode"] unsignedIntValue] != 4) continue; // Triangles.
                NSDictionary *names = dict(part[@"attributes"]);
                Run p = run_of(json, names[@"POSITION"], bin, @"VEC3"), n = run_of(json, names[@"NORMAL"], bin, @"VEC3"), ix = run_of(json, part[@"indices"], bin, @"SCALAR");
                if (!p.count || n.count != p.count || !ix.count) continue;
                NSUInteger m = [part[@"material"] isKindOfClass:NSNumber.class] ? MIN([part[@"material"] unsignedIntegerValue], paints - 1) : paints - 1;
                if (surface) [[mesh[@"name"] hasSuffix:@"mask"] ? masks : surfaces addIndex:m];
                if (!fill) { points += p.count; corners += ix.count / 3 * 3; paint[m].count += ix.count / 3 * 3; continue; }
                Vertex *v = (Vertex *)made.vertices.contents + base;
                for (size_t k = 0; k < p.count; k++) {
                    float a[3], b[3];
                    memcpy(a, p.from + k * p.step, 12); memcpy(b, n.from + k * n.step, 12);
                    simd_float3 q = simd_mul(all[i].to, simd_make_float4(a[0], a[1], a[2], 1)).xyz;
                    lo = simd_min(lo, q); hi = simd_max(hi, q);
                    if (bare) { board_lo = simd_min(board_lo, q); board_hi = simd_max(board_hi, q); }
                    v[k].at = MTLPackedFloat3Make(q.x, q.y, q.z);
                    v[k].normal = packed_normal(simd_mul(turn, simd_make_float3(b[0], b[1], b[2])));
                }
                uint32_t *to = (uint32_t *)made.indices.contents + paint[m].start + paint[m].count;
                for (size_t k = 0; k < ix.count / 3 * 3; k++) { uint32_t x = index_at(ix, k); to[k] = base + (x < p.count ? x : 0); }
                paint[m].count += ix.count / 3 * 3;
                base += p.count;
            }
        }
        if (!fill) continue;
        for (NSUInteger i = 0; i < paints; i++) {
            NSDictionary *look = dict(dict(i < materials.count ? materials[i] : nil)[@"pbrMetallicRoughness"]);
            NSArray *c = list(look[@"baseColorFactor"]);
            paint[i].color = c.count == 4 ? simd_make_float4(number(c[0], 1), number(c[1], 1), number(c[2], 1), number(c[3], 1)) : simd_make_float4(.6, .6, .6, 1);
            // KiCad writes the board's own colours as they look on a screen, and glTF means amounts of light.
            if ([surfaces containsIndex:i]) for (int k = 0; k < 3; k++) paint[i].color[k] = linear(paint[i].color[k]) * .85f;
            // Its own picture shows the mask twice as bright as the file has it, with the copper only just through it.
            if ([masks containsIndex:i]) { for (int k = 0; k < 3; k++) paint[i].color[k] = linear(MIN(paint[i].color[k] * 1.9f, 1)); paint[i].color.w = 1 - (1 - paint[i].color.w) * .7f; }
            // Parts are right as they are, but its picture lights them more.
            if (![surfaces containsIndex:i] && ![masks containsIndex:i]) for (int k = 0; k < 3; k++) paint[i].color[k] = MIN(paint[i].color[k] * 1.5f, 1);
            // KiCad leaves both out for a part's own colours. glTF's defaults would make every part bare metal.
            paint[i].metal = number(look[@"metallicFactor"], 0);
            paint[i].rough = number(look[@"roughnessFactor"], .5);
        }
        if (!(board_lo.x < board_hi.x)) { board_lo = lo; board_hi = hi; }
        made.paints = paint_data;
        made.middle = (board_lo + board_hi) / 2;
        made.scale = 8 * 1.6f / MAX(MAX(board_hi.x - board_lo.x, board_hi.z - board_lo.z), 1e-6f);
        made.reach = simd_length(simd_max(hi - made.middle, made.middle - lo)) * made.scale;
        return made;
    }
    return nil;
}

/// Starts reading a model. The one that shows stays until this one is ready.
void fabsolid_load(const uint8_t *path, size_t len) {
    @autoreleasepool {
        NSString *file = [[NSString alloc] initWithBytes:path length:len encoding:NSUTF8StringEncoding];
        uint64_t ask = ++g_ask;
        g_state = 1;
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            NSString *why = nil;
            FabModel *model = nil;
            @autoreleasepool { why = prepare(); if (!why) model = read_model(file, &why); }
            // Reading leaves a few dozen MB of free pages behind, which would stay with the app.
            malloc_zone_pressure_relief(NULL, 0);
            dispatch_async(dispatch_get_main_queue(), ^{
                if (ask != g_ask) return;
                if (!model) { failed(why ?: @"The 3D model cannot be read"); return; }
                g_model = model; g_state = 2;
            });
        });
    }
}

uint32_t fabsolid_state(void) { return g_state; }

uint64_t fabsolid_error(uint8_t *out, size_t cap) {
    @autoreleasepool {
        NSData *d = [g_why dataUsingEncoding:NSUTF8StringEncoding];
        size_t n = MIN(d.length, cap);
        memcpy(out, d.bytes, n);
        return n;
    }
}

static id<MTLTexture> texture(MTLPixelFormat format, uint32_t w, uint32_t h, BOOL shown) {
    MTLTextureDescriptor *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:format width:w height:h mipmapped:NO];
    d.usage = MTLTextureUsageRenderTarget | (shown ? MTLTextureUsageShaderRead : 0);
    d.storageMode = MTLStorageModePrivate;
    // The smoothed picture and its depths only ever exist inside the graphics chip, so they take no memory.
    if (!shown) { d.textureType = MTLTextureType2DMultisample; d.sampleCount = 4; d.storageMode = MTLStorageModeMemoryless; }
    return [g_device newTextureWithDescriptor:d];
}

static simd_float4x4 turned(float degrees, simd_float3 axis) { return simd_matrix4x4(simd_quaternion(degrees * (float)M_PI / 180, axis)); }

/// Draws the board as KiCad's own camera would see it and returns the texture, or 0. `side` is 0 top, 1 bottom, 2 front.
uint64_t fabsolid_draw(uint32_t side, float tilt, float turn, float zoom, float lift, uint32_t w, uint32_t h) {
    @autoreleasepool {
        if (!g_model || w == 0 || h == 0 || w > 8192 || h > 8192) return 0;
        g_next = (g_next + 1) % 3;
        if (g_shown[g_next].width != w || g_shown[g_next].height != h) g_shown[g_next] = texture(MTLPixelFormatBGRA8Unorm_sRGB, w, h, YES);
        if (g_color.width != w || g_color.height != h) { g_color = texture(MTLPixelFormatBGRA8Unorm_sRGB, w, h, NO); g_depth = texture(MTLPixelFormatDepth32Float, w, h, NO); }
        if (!g_shown[g_next] || !g_color || !g_depth) return 0;

        // KiCad: 16 units away at zoom 1, 45 degrees high, and flat in the views that are not turned.
        BOOL flat = tilt == 0 && turn == 0;
        float far = 16 / MAX(MIN(zoom, 50), .5f), tang = tanf((float)M_PI / 8), ratio = (float)w / h, reach = g_model.reach * 1.01f;
        float s = g_model.scale;
        // The model is y up and z towards the viewer, KiCad's picture x right, y up and z out of the board.
        simd_float4x4 stand = simd_matrix(simd_make_float4(s, 0, 0, 0), simd_make_float4(0, 0, s, 0), simd_make_float4(0, -s, 0, 0), simd_make_float4(0, 0, 0, 1));
        simd_float4x4 centre = matrix_identity_float4x4, back = matrix_identity_float4x4;
        centre.columns[3] = simd_make_float4(-g_model.middle, 1);
        back.columns[3] = simd_make_float4(0, lift, -far, 1);
        simd_float4x4 around = simd_mul(simd_mul(turned((side == 2 ? -90 : 0) - tilt, simd_make_float3(1, 0, 0)), turned(side == 1 ? 180 : 0, simd_make_float3(0, 1, 0))), turned(turn, simd_make_float3(0, 0, 1)));
        Camera c;
        c.view = simd_mul(simd_mul(back, around), simd_mul(stand, centre));
        // Only as deep as the board, so thin layers on it never flicker through each other.
        float near = MAX(far - reach, .05f), end = far + reach;
        if (flat) c.clip = simd_matrix(simd_make_float4(1 / (ratio * far * tang), 0, 0, 0), simd_make_float4(0, 1 / (far * tang), 0, 0), simd_make_float4(0, 0, -1 / (2 * reach), 0), simd_make_float4(0, 0, -(far - reach) / (2 * reach), 1));
        else c.clip = simd_matrix(simd_make_float4(1 / (ratio * tang), 0, 0, 0), simd_make_float4(0, 1 / tang, 0, 0), simd_make_float4(0, 0, end / (near - end), -1), simd_make_float4(0, 0, near * end / (near - end), 0));
        c.clip = simd_mul(c.clip, c.view);

        MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor new];
        pass.colorAttachments[0].texture = g_color;
        pass.colorAttachments[0].resolveTexture = g_shown[g_next];
        pass.colorAttachments[0].loadAction = MTLLoadActionClear;
        pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0); // The app's own background shows around the board.
        pass.colorAttachments[0].storeAction = MTLStoreActionMultisampleResolve;
        pass.depthAttachment.texture = g_depth;
        pass.depthAttachment.loadAction = MTLLoadActionClear;
        pass.depthAttachment.storeAction = MTLStoreActionDontCare;
        pass.depthAttachment.clearDepth = 1;
        id<MTLCommandBuffer> work = [g_queue commandBuffer];
        id<MTLRenderCommandEncoder> e = [work renderCommandEncoderWithDescriptor:pass];
        [e setVertexBuffer:g_model.vertices offset:0 atIndex:0];
        [e setVertexBytes:&c length:sizeof c atIndex:1];
        float level = flat ? 1 : 0;
        [e setFragmentBytes:&level length:4 atIndex:1];
        const Paint *paint = g_model.paints.bytes;
        NSUInteger paints = g_model.paints.length / sizeof(Paint);
        for (int clear = 0; clear < 2; clear++) {
            [e setRenderPipelineState:clear ? g_clear : g_solid];
            [e setDepthStencilState:clear ? g_keep : g_write];
            for (NSUInteger i = 0; i < paints; i++) {
                if (!paint[i].count || (paint[i].color.w < .999f) != clear) continue;
                [e setFragmentBytes:&paint[i] length:sizeof(Paint) atIndex:0];
                [e drawIndexedPrimitives:MTLPrimitiveTypeTriangle indexCount:paint[i].count indexType:MTLIndexTypeUInt32 indexBuffer:g_model.indices indexBufferOffset:(NSUInteger)paint[i].start * 4];
            }
        }
        [e endEncoding];
        [work commit];
        // Blood reads the texture from a queue of its own, which does not wait for this one.
        [work waitUntilCompleted];
        if (work.status != MTLCommandBufferStatusCompleted) { g_why = work.error.localizedDescription ?: @"The graphics card gave up"; return 0; }
        return (uint64_t)(uintptr_t)(__bridge void *)g_shown[g_next];
    }
}

/// Frees the pictures. `all` also takes the one that shows, for when the screen closes.
void fabsolid_rest(uint32_t all) {
    @autoreleasepool {
        for (uint32_t i = 0; i < 3; i++) if (all || i != g_next) g_shown[i] = nil;
        if (all) g_color = g_depth = nil;
    }
}

/// Forgets the model too.
void fabsolid_drop(void) {
    fabsolid_rest(1);
    @autoreleasepool { g_ask++; g_state = 0; g_model = nil; }
}
