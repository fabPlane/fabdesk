// One open PDF, drawn by darkline (https://github.com/anomalyco/darkline). `pdf.blood` declares these
// calls. darkline is Rust; its `reader-ffi` crate builds a library with a C interface, loaded here at run
// time so that the prototype builds and runs without it. Only the calls used below are declared.
#include <dlfcn.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// READER_ABI_VERSION in darkline's crates/ffi/include/reader.h. The interface may change with it.
#define ABI 56
#define FORMAT_PDF 0

typedef struct { float width, height; } Size;

static struct {
    uint32_t (*abi)(void);
    const char *(*last_error)(void);
    void (*set_enabled_formats)(uint32_t);
    int (*open_path)(const char *, const uint8_t *, size_t, void **);
    void (*close)(void *);
    uint32_t (*page_count)(const void *);
    int (*page_sizes)(const void *, uint32_t, const uint32_t *, size_t, Size *, size_t, uint32_t *);
    int (*render)(const void *, uint32_t, float, uint32_t, uint32_t, uint32_t, uint32_t, uint8_t *, size_t, size_t, const void *, uint32_t, uint32_t *);
} lib;

static void *g_doc;
static Size *g_sizes;
static uint32_t g_pages;
static char g_error[256];

static uint32_t fail(const char *why) {
    snprintf(g_error, sizeof g_error, "%s", why && *why ? why : "unknown error");
    return 0;
}

/// Loads darkline's library. Returns 0 when it is missing or has another interface version.
uint32_t fabpdf_load(const uint8_t *path, size_t len) {
    char name[4096];
    if (len == 0 || len >= sizeof name) return fail("no library");
    memcpy(name, path, len);
    name[len] = 0;
    void *so = dlopen(name, RTLD_NOW | RTLD_LOCAL);
    if (!so) return fail(dlerror());
#define LOAD(field) if (!(*(void **)&lib.field = dlsym(so, "reader_" #field))) return fail("missing reader_" #field)
    if (!(*(void **)&lib.abi = dlsym(so, "reader_abi_version"))) return fail("not a darkline library");
    if (lib.abi() != ABI) return fail("this darkline version has another interface");
    LOAD(last_error); LOAD(set_enabled_formats); LOAD(open_path); LOAD(close); LOAD(page_count); LOAD(page_sizes); LOAD(render);
#undef LOAD
    lib.set_enabled_formats(0); // PDF only.
    return 1;
}

void fabpdf_close(void) {
    if (g_doc) lib.close(g_doc);
    free(g_sizes);
    g_doc = NULL; g_sizes = NULL; g_pages = 0;
}

/// Opens a PDF held in memory and returns its page count, or 0. Nothing in it runs: darkline executes
/// document scripts only through calls this file does not make.
uint32_t fabpdf_open(const uint8_t *bytes, size_t len) {
    fabpdf_close();
    // darkline opens paths, so the bytes pass through a private file that is gone once it is open.
    const char *dir = getenv("TMPDIR");
    char path[4096];
    snprintf(path, sizeof path, "%s/fabpdf-XXXXXX", dir && *dir ? dir : "/tmp");
    int fd = mkstemp(path);
    if (fd < 0) return fail("could not write a temporary file");
    size_t done = 0;
    while (done < len) {
        ssize_t n = write(fd, bytes + done, len - done);
        if (n <= 0) break;
        done += (size_t)n;
    }
    close(fd);
    void *doc = NULL;
    int status = done == len ? lib.open_path(path, NULL, 0, &doc) : -1;
    unlink(path);
    if (status != 0 || !doc) return fail(done == len ? lib.last_error() : "could not write a temporary file");
    g_doc = doc;
    g_pages = lib.page_count(doc);
    // The library refuses more pages than this too.
    if (g_pages == 0 || g_pages > 1048576) { fabpdf_close(); return fail("this PDF has no readable pages"); }
    g_sizes = calloc(g_pages, sizeof(Size));
    uint32_t exact = 0;
    if (!g_sizes || lib.page_sizes(doc, 1 /* exact */, NULL, 0, g_sizes, g_pages, &exact) != 0) {
        fail(lib.last_error());
        fabpdf_close();
        return 0;
    }
    return g_pages;
}

float fabpdf_width(uint32_t page) { return page < g_pages ? g_sizes[page].width : 0; }
float fabpdf_height(uint32_t page) { return page < g_pages ? g_sizes[page].height : 0; }

/// Draws `w` by `h` pixels of a page, from `x`, `y`, at `scale` pixels a point. White paper, RGBA.
uint32_t fabpdf_render(uint32_t page, float scale, uint32_t x, uint32_t y, uint32_t w, uint32_t h, uint8_t *out, size_t cap) {
    if (!g_doc || page >= g_pages || w == 0 || h == 0 || (size_t)w * 4 * h > cap) return fail("bad request");
    uint32_t rendered = 0;
    if (lib.render(g_doc, page, scale, x, y, w, h, out, (size_t)w * 4, cap, NULL, 2 /* RGBX */, &rendered) != 0) return fail(lib.last_error());
    return 1;
}

/// Copies the last failure's message and returns its length.
uint64_t fabpdf_error(uint8_t *out, size_t cap) {
    size_t n = strlen(g_error);
    if (n > cap) n = cap;
    memcpy(out, g_error, n);
    return n;
}
