#define _GNU_SOURCE
#include <arpa/inet.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <time.h>

#include "wl-capture.h"

#define TILE 32
#define STILL_MS 150
/* A tile this recently changed counts as moving. */
#define HOT_MS 300
/* A capture that has waited this long means nothing changed since the last frame. */
#define QUIET_MS 20
#define ACTIVE_MS 25
#define EMPTY_MS 100
#define BUSY_MS 250
#define BUSY_AFTER_MS 1000
#define STRIP_TILES 8
#define MAX_OUTPUTS 16

struct output {
    struct wl_output *wl;
    char name[128];
};

struct tile {
    int64_t changed;
    bool sent;
};

struct app {
    struct wl_display *display;
    struct wl_shm *shm;
    struct ext_output_image_capture_source_manager_v1 *sources;
    struct ext_image_copy_capture_manager_v1 *copies;
    struct output outputs[MAX_OUTPUTS];
    int n_outputs;
    struct capture capture;
    /* The screen as last captured; tiles are compared with it, since compositors report more damage than changed. */
    struct shm_image screen;
    struct tile *tiles;
    bool *touched;
    bool *cleared;
    int cols, rows;
    int sent;
    int64_t last_frame, asked, next_request, hot_since;
    bool busy;
};

static volatile sig_atomic_t stop_requested;

static void on_signal(int sig) {
    (void)sig;
    stop_requested = 1;
}

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void emit(char type, const void *payload, size_t len) {
    uint8_t head[5] = {(uint8_t)type};
    uint32_t size = htonl((uint32_t)len);
    memcpy(head + 1, &size, 4);
    if (!write_all(STDOUT_FILENO, head, sizeof(head)) || !write_all(STDOUT_FILENO, payload, len)) stop_requested = 1;
}

struct rect {
    int col, row, cols, rows;
};

static void rect_bytes(const struct app *a, const struct rect *r, uint8_t out[8]) {
    int x = r->col * TILE, y = r->row * TILE, w = r->cols * TILE, h = r->rows * TILE;
    if (x + w > a->screen.width) w = a->screen.width - x;
    if (y + h > a->screen.height) h = a->screen.height - y;
    uint16_t v[4] = {htons((uint16_t)x), htons((uint16_t)y), htons((uint16_t)w), htons((uint16_t)h)};
    memcpy(out, v, 8);
}

/* The next rectangle of set tiles, unset as it's taken. */
static bool take_rect(const struct app *a, bool *set, int *from, int max_rows, struct rect *out) {
    int total = a->cols * a->rows;
    while (*from < total && !set[*from]) (*from)++;
    if (*from >= total) return false;
    int row = *from / a->cols, col = *from % a->cols, cols = 0, rows = 0;
    while (col + cols < a->cols && set[row * a->cols + col + cols]) cols++;
    for (rows = 1; rows < max_rows && row + rows < a->rows; rows++) {
        bool whole = true;
        for (int c = 0; c < cols && whole; c++) whole = set[(row + rows) * a->cols + col + c];
        if (!whole) break;
    }
    for (int r = 0; r < rows; r++) memset(&set[(row + r) * a->cols + col], 0, (size_t)cols);
    *out = (struct rect){col, row, cols, rows};
    return true;
}

static void emit_cleared(struct app *a) {
    struct bytes out = {0};
    struct rect r;
    int from = 0;
    while (take_rect(a, a->cleared, &from, a->rows, &r)) {
        uint8_t raw[8];
        rect_bytes(a, &r, raw);
        bytes_add(&out, raw, sizeof(raw));
    }
    if (out.used && !out.failed) emit('D', out.data, out.used);
    free(out.data);
}

static void emit_reset(struct app *a) {
    uint16_t size[2] = {htons((uint16_t)a->screen.width), htons((uint16_t)a->screen.height)};
    emit('S', size, sizeof(size));
    for (int i = 0; i < a->cols * a->rows; i++) a->tiles[i].sent = false;
    a->sent = 0;
}

static void clear_all(struct app *a) {
    if (!a->sent) return;
    emit_reset(a);
}

static bool resize(struct app *a) {
    const struct shm_image *image = &a->capture.image;
    free(a->screen.data);
    free(a->tiles);
    free(a->touched);
    free(a->cleared);
    a->screen = *image;
    a->screen.buffer = NULL;
    a->screen.data = malloc(image->size);
    a->cols = (image->width + TILE - 1) / TILE;
    a->rows = (image->height + TILE - 1) / TILE;
    size_t n = (size_t)a->cols * (size_t)a->rows;
    a->tiles = calloc(n, sizeof(*a->tiles));
    a->touched = calloc(n, sizeof(bool));
    a->cleared = calloc(n, sizeof(bool));
    if (!a->screen.data || !a->tiles || !a->touched || !a->cleared) return false;
    /* Different from any frame, so the first one marks every tile. */
    memset(a->touched, 1, n);
    for (size_t i = 0; i < image->size; i++) a->screen.data[i] = (uint8_t)~image->data[i];
    a->busy = false;
    a->hot_since = 0;
    emit_reset(a);
    return true;
}

static void on_damage(void *data, int x, int y, int w, int h) {
    struct app *a = data;
    if (!a->tiles || a->capture.resized) return;
    int left = x < 0 ? 0 : x / TILE, top = y < 0 ? 0 : y / TILE;
    int right = (x + w + TILE - 1) / TILE, bottom = (y + h + TILE - 1) / TILE;
    if (right > a->cols) right = a->cols;
    if (bottom > a->rows) bottom = a->rows;
    for (int r = top; r < bottom; r++)
        for (int c = left; c < right; c++) a->touched[r * a->cols + c] = true;
}

static bool update_tile(struct app *a, int col, int row) {
    const struct shm_image *image = &a->capture.image;
    int x = col * TILE, y = row * TILE;
    size_t width = (size_t)(x + TILE > image->width ? image->width - x : TILE) * (size_t)image->bpp;
    int bottom = y + TILE > image->height ? image->height : y + TILE;
    bool changed = false;
    for (; y < bottom; y++) {
        size_t at = (size_t)y * (size_t)image->stride + (size_t)x * (size_t)image->bpp;
        if (!changed && memcmp(a->screen.data + at, image->data + at, width) == 0) continue;
        changed = true;
        memcpy(a->screen.data + at, image->data + at, width);
    }
    return changed;
}

static bool on_frame(void *data) {
    struct app *a = data;
    int64_t now = now_ms();
    if (a->capture.resized) {
        a->capture.resized = false;
        if (!resize(a)) {
            stop_requested = 1;
            return false;
        }
    }
    bool any = false;
    for (int i = 0; i < a->cols * a->rows; i++) {
        if (!a->touched[i]) continue;
        a->touched[i] = false;
        if (!update_tile(a, i % a->cols, i / a->cols)) continue;
        a->tiles[i].changed = now;
        if (a->tiles[i].sent) {
            a->tiles[i].sent = false;
            a->sent--;
            a->cleared[i] = any = true;
        }
    }
    if (any) emit_cleared(a);
    /* Sharp tiles are taken down as they change, so while any are up the screen is watched closely.
     * The first change after a pause is answered at once: its capture was already waiting. */
    a->last_frame = now;
    a->next_request = now + (a->busy ? BUSY_MS : a->sent ? ACTIVE_MS : EMPTY_MS);
    return false;
}

/* A screen that's mostly moving, as a game's is, gets no patches and few captures until it settles. */
static void update_busy(struct app *a, int64_t now) {
    int total = a->cols * a->rows, hot = 0;
    for (int i = 0; i < total; i++) hot += now - a->tiles[i].changed < HOT_MS;
    if (hot * 5 <= total * 2) {
        a->hot_since = 0;
        a->busy = false;
        return;
    }
    if (!a->hot_since) a->hot_since = now;
    if (!a->busy && now - a->hot_since >= BUSY_AFTER_MS) {
        a->busy = true;
        clear_all(a);
    }
}

/* Sends one strip of tiles that have held still, and says whether there may be more. */
static bool send_still(struct app *a, int64_t now) {
    if (!a->tiles || a->busy) return false;
    bool waiting = a->capture.frame && now - a->asked >= QUIET_MS;
    int64_t known = waiting ? now : a->last_frame;
    int total = a->cols * a->rows;
    bool *settled = calloc((size_t)total, sizeof(bool));
    if (!settled) return false;
    for (int i = 0; i < total; i++) settled[i] = !a->tiles[i].sent && known - a->tiles[i].changed >= STILL_MS;
    struct rect r;
    int from = 0;
    bool found = take_rect(a, settled, &from, STRIP_TILES, &r);
    free(settled);
    if (!found) return false;
    struct bytes out = {0};
    uint8_t raw[8];
    rect_bytes(a, &r, raw);
    bytes_add(&out, raw, sizeof(raw));
    int w = raw[4] << 8 | raw[5], h = raw[6] << 8 | raw[7];
    if (png_encode(&out, &a->screen, r.col * TILE, r.row * TILE, w, h, false)) {
        emit('P', out.data, out.used);
        for (int y = r.row; y < r.row + r.rows; y++)
            for (int x = r.col; x < r.col + r.cols; x++) a->tiles[y * a->cols + x].sent = true;
        a->sent += r.rows * r.cols;
    }
    free(out.data);
    return true;
}

static void output_name(void *data, struct wl_output *wl, const char *name) {
    struct output *o = data;
    (void)wl;
    snprintf(o->name, sizeof(o->name), "%s", name);
}
static void output_geometry(void *d, struct wl_output *o, int32_t x, int32_t y, int32_t pw, int32_t ph, int32_t sp,
                            const char *make, const char *model, int32_t t) {
    (void)d; (void)o; (void)x; (void)y; (void)pw; (void)ph; (void)sp; (void)make; (void)model; (void)t;
}
static void output_mode(void *d, struct wl_output *o, uint32_t f, int32_t w, int32_t h, int32_t r) {
    (void)d; (void)o; (void)f; (void)w; (void)h; (void)r;
}
static void output_done(void *d, struct wl_output *o) { (void)d; (void)o; }
static void output_scale(void *d, struct wl_output *o, int32_t f) { (void)d; (void)o; (void)f; }
static void output_description(void *d, struct wl_output *o, const char *s) { (void)d; (void)o; (void)s; }
static const struct wl_output_listener output_listener = {
    .geometry = output_geometry,
    .mode = output_mode,
    .done = output_done,
    .scale = output_scale,
    .name = output_name,
    .description = output_description,
};

static void registry_global(void *data, struct wl_registry *reg, uint32_t name, const char *interface, uint32_t version) {
    struct app *a = data;
    if (strcmp(interface, wl_shm_interface.name) == 0) {
        a->shm = wl_registry_bind(reg, name, &wl_shm_interface, 1);
    } else if (strcmp(interface, ext_output_image_capture_source_manager_v1_interface.name) == 0) {
        a->sources = wl_registry_bind(reg, name, &ext_output_image_capture_source_manager_v1_interface, 1);
    } else if (strcmp(interface, ext_image_copy_capture_manager_v1_interface.name) == 0) {
        a->copies = wl_registry_bind(reg, name, &ext_image_copy_capture_manager_v1_interface, 1);
    } else if (strcmp(interface, wl_output_interface.name) == 0 && version >= 4 && a->n_outputs < MAX_OUTPUTS) {
        struct output *o = &a->outputs[a->n_outputs++];
        o->wl = wl_registry_bind(reg, name, &wl_output_interface, 4);
        wl_output_add_listener(o->wl, &output_listener, o);
    }
}
static void registry_global_remove(void *d, struct wl_registry *r, uint32_t n) { (void)d; (void)r; (void)n; }
static const struct wl_registry_listener registry_listener = {
    .global = registry_global,
    .global_remove = registry_global_remove,
};

int main(int argc, char **argv) {
    const char *want = NULL;
    uint32_t options = 0;
    bool bad = false;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--output") == 0 && i + 1 < argc) want = argv[++i];
        else if (strcmp(argv[i], "--cursors") == 0) options = EXT_IMAGE_COPY_CAPTURE_MANAGER_V1_OPTIONS_PAINT_CURSORS;
        else bad = true;
    }
    if (!want || bad) {
        fprintf(stderr, "usage: wl-still --output NAME [--cursors]\n");
        return 2;
    }
    struct sigaction sa = {.sa_handler = on_signal};
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    struct app a;
    memset(&a, 0, sizeof(a));
    a.display = wl_display_connect(NULL);
    if (!a.display) {
        fprintf(stderr, "wl-still: failed to connect to Wayland display\n");
        return 1;
    }
    struct wl_registry *registry = wl_display_get_registry(a.display);
    wl_registry_add_listener(registry, &registry_listener, &a);
    wl_display_roundtrip(a.display);
    wl_display_roundtrip(a.display);
    struct wl_output *output = NULL;
    for (int i = 0; i < a.n_outputs; i++)
        if (strcmp(a.outputs[i].name, want) == 0) output = a.outputs[i].wl;
    if (!output || !a.shm || !a.sources || !a.copies) {
        fprintf(stderr, "wl-still: %s\n", output ? "the compositor can't copy its screen this way" : "no such output");
        return 1;
    }
    a.capture.shm = a.shm;
    a.capture.on_damage = on_damage;
    a.capture.on_frame = on_frame;
    a.capture.data = &a;
    struct ext_image_capture_source_v1 *source = ext_output_image_capture_source_manager_v1_create_source(a.sources, output);
    capture_start(&a.capture, ext_image_copy_capture_manager_v1_create_session(a.copies, source, options));
    fcntl(STDIN_FILENO, F_SETFL, fcntl(STDIN_FILENO, F_GETFL, 0) | O_NONBLOCK);

    unsigned requests = 0;
    while (!stop_requested && !a.capture.stopped) {
        int64_t now = now_ms();
        if (!a.capture.frame && a.capture.constrained && now >= a.next_request) capture_request(&a.capture);
        if (a.capture.requests != requests) {
            requests = a.capture.requests;
            a.asked = now;
        }
        bool more = false;
        if (a.tiles) {
            update_busy(&a, now);
            more = send_still(&a, now);
        }
        while (wl_display_prepare_read(a.display) != 0)
            if (wl_display_dispatch_pending(a.display) < 0) return 1;
        wl_display_flush(a.display);
        bool rested = a.tiles && a.sent == a.cols * a.rows;
        int timeout = more ? 0 : a.capture.frame ? (rested ? 1000 : 50) : (int)(a.next_request - now);
        if (timeout < 0) timeout = 0;
        struct pollfd fds[2] = {{.fd = STDIN_FILENO, .events = POLLIN}, {.fd = wl_display_get_fd(a.display), .events = POLLIN}};
        if (poll(fds, 2, timeout) < 0 && errno != EINTR) {
            wl_display_cancel_read(a.display);
            break;
        }
        if (fds[1].revents & POLLIN) {
            if (wl_display_read_events(a.display) < 0 || wl_display_dispatch_pending(a.display) < 0) return 1;
        } else {
            wl_display_cancel_read(a.display);
        }
        if (fds[1].revents & (POLLHUP | POLLERR)) return 1;
        if (fds[0].revents & (POLLIN | POLLHUP)) {
            char buf[64];
            ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
            if (n == 0) break;
            /* A new viewer has nothing yet: start over with the picture already here. */
            if (n > 0 && memchr(buf, 'f', (size_t)n) && a.tiles) emit_reset(&a);
        }
    }
    if (a.capture.stopped) fprintf(stderr, "wl-still: the compositor ended the capture\n");
    return a.capture.stopped ? 1 : 0;
}
