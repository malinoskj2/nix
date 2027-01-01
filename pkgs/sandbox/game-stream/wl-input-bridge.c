#define _GNU_SOURCE
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <time.h>

#include <wayland-client.h>
#include <xkbcommon/xkbcommon.h>

#include "virtual-keyboard-unstable-v1-client-protocol.h"
#include "wl-capture.h"
#include "wlr-virtual-pointer-unstable-v1-client-protocol.h"

#define MAX_KEYS 512
#define BTN_FIRST 272
#define BTN_COUNT 8
#define MAX_OUTPUTS 16
/* A motion the compositor took without moving the cursor, as at an edge, counts as seen after this. */
#define SETTLE_MS 30
/* wl_pointer axis units of one wheel notch. */
#define NOTCH 15.0

struct output {
    struct wl_output *wl;
    char name[128];
};

/*
 * The cursor as the compositor draws it, reported on stdout for the page to draw instead. Each
 * position carries the number of the last motion it includes, which wl_display_sync tells: a
 * position event that follows a motion's sync was made after that motion.
 */
struct cursor {
    struct capture capture;
    struct ext_image_copy_capture_cursor_session_v1 *session;
    bool visible, was_visible;
    bool has_image, new_image, moved;
    int x, y, hot_x, hot_y, sent_hot_x, sent_hot_y;
    uint32_t synced, reported;
    int64_t synced_at;
};

struct app {
    struct wl_display *display;
    struct wl_seat *seat;
    bool has_pointer;
    struct wl_shm *shm;
    struct ext_output_image_capture_source_manager_v1 *sources;
    struct ext_image_copy_capture_manager_v1 *copies;
    struct cursor cursor;
    uint32_t motion, motion_asked;
    struct zwlr_virtual_pointer_manager_v1 *vptr_mgr;
    uint32_t vptr_mgr_version;
    struct zwlr_virtual_pointer_v1 *vptr;
    struct zwp_virtual_keyboard_manager_v1 *vkb_mgr;
    struct zwp_virtual_keyboard_v1 *vkb;
    struct output outputs[MAX_OUTPUTS];
    int n_outputs;
    struct xkb_context *xkb_ctx;
    struct xkb_keymap *xkb_keymap;
    struct xkb_state *xkb_state;
    bool keys_down[MAX_KEYS];
    bool btns_down[BTN_COUNT];
};

static volatile sig_atomic_t stop_requested;

static void on_signal(int sig) {
    (void)sig;
    stop_requested = 1;
}

static uint32_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)(ts.tv_sec * 1000ULL + ts.tv_nsec / 1000000ULL);
}

static int64_t now64(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void output_name(void *data, struct wl_output *wl, const char *name) {
    struct output *o = data;
    (void)wl;
    snprintf(o->name, sizeof(o->name), "%s", name);
}

static void output_noop_geometry(void *d, struct wl_output *o, int32_t x, int32_t y, int32_t pw, int32_t ph,
                                 int32_t sp, const char *make, const char *model, int32_t t) {
    (void)d; (void)o; (void)x; (void)y; (void)pw; (void)ph; (void)sp; (void)make; (void)model; (void)t;
}
static void output_noop_mode(void *d, struct wl_output *o, uint32_t f, int32_t w, int32_t h, int32_t r) {
    (void)d; (void)o; (void)f; (void)w; (void)h; (void)r;
}
static void output_noop_done(void *d, struct wl_output *o) { (void)d; (void)o; }
static void output_noop_scale(void *d, struct wl_output *o, int32_t f) { (void)d; (void)o; (void)f; }
static void output_noop_description(void *d, struct wl_output *o, const char *s) { (void)d; (void)o; (void)s; }

static const struct wl_output_listener output_listener = {
    .geometry = output_noop_geometry,
    .mode = output_noop_mode,
    .done = output_noop_done,
    .scale = output_noop_scale,
    .name = output_name,
    .description = output_noop_description,
};

static void seat_capabilities(void *data, struct wl_seat *seat, uint32_t capabilities) {
    struct app *a = data;
    (void)seat;
    a->has_pointer = capabilities & WL_SEAT_CAPABILITY_POINTER;
}
static const struct wl_seat_listener seat_listener = {.capabilities = seat_capabilities};

static void registry_global(void *data, struct wl_registry *reg, uint32_t name, const char *interface,
                            uint32_t version) {
    struct app *a = data;
    if (strcmp(interface, wl_seat_interface.name) == 0 && !a->seat) {
        a->seat = wl_registry_bind(reg, name, &wl_seat_interface, 1);
        wl_seat_add_listener(a->seat, &seat_listener, a);
    } else if (strcmp(interface, wl_shm_interface.name) == 0) {
        a->shm = wl_registry_bind(reg, name, &wl_shm_interface, 1);
    } else if (strcmp(interface, ext_output_image_capture_source_manager_v1_interface.name) == 0) {
        a->sources = wl_registry_bind(reg, name, &ext_output_image_capture_source_manager_v1_interface, 1);
    } else if (strcmp(interface, ext_image_copy_capture_manager_v1_interface.name) == 0) {
        a->copies = wl_registry_bind(reg, name, &ext_image_copy_capture_manager_v1_interface, 1);
    } else if (strcmp(interface, zwlr_virtual_pointer_manager_v1_interface.name) == 0 && !a->vptr_mgr) {
        a->vptr_mgr_version = version >= 2 ? 2 : 1;
        a->vptr_mgr = wl_registry_bind(reg, name, &zwlr_virtual_pointer_manager_v1_interface, a->vptr_mgr_version);
    } else if (strcmp(interface, zwp_virtual_keyboard_manager_v1_interface.name) == 0 && !a->vkb_mgr) {
        a->vkb_mgr = wl_registry_bind(reg, name, &zwp_virtual_keyboard_manager_v1_interface, 1);
    } else if (strcmp(interface, wl_output_interface.name) == 0 && version >= 4 && a->n_outputs < MAX_OUTPUTS) {
        struct output *o = &a->outputs[a->n_outputs++];
        o->wl = wl_registry_bind(reg, name, &wl_output_interface, 4);
        wl_output_add_listener(o->wl, &output_listener, o);
    }
}

static void registry_global_remove(void *data, struct wl_registry *reg, uint32_t name) {
    (void)data; (void)reg; (void)name;
}

static const struct wl_registry_listener registry_listener = {
    .global = registry_global,
    .global_remove = registry_global_remove,
};

static int init_keymap(struct app *a) {
    a->xkb_ctx = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
    if (!a->xkb_ctx) return -1;
    struct xkb_rule_names names = {.rules = "evdev", .model = "pc105", .layout = "us", .variant = "", .options = ""};
    a->xkb_keymap = xkb_keymap_new_from_names(a->xkb_ctx, &names, XKB_KEYMAP_COMPILE_NO_FLAGS);
    if (!a->xkb_keymap) return -1;
    a->xkb_state = xkb_state_new(a->xkb_keymap);
    if (!a->xkb_state) return -1;

    char *map = xkb_keymap_get_as_string(a->xkb_keymap, XKB_KEYMAP_FORMAT_TEXT_V1);
    if (!map) return -1;
    size_t len = strlen(map) + 1;
    int fd = memfd_create("wl-input-keymap", MFD_CLOEXEC);
    if (fd < 0 || ftruncate(fd, (off_t)len) < 0 || write(fd, map, len) != (ssize_t)len) {
        if (fd >= 0) close(fd);
        free(map);
        return -1;
    }
    free(map);
    zwp_virtual_keyboard_v1_keymap(a->vkb, WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1, fd, (uint32_t)len);
    close(fd);
    return 0;
}

static void send_modifiers(struct app *a) {
    zwp_virtual_keyboard_v1_modifiers(a->vkb, xkb_state_serialize_mods(a->xkb_state, XKB_STATE_MODS_DEPRESSED),
                                      xkb_state_serialize_mods(a->xkb_state, XKB_STATE_MODS_LATCHED),
                                      xkb_state_serialize_mods(a->xkb_state, XKB_STATE_MODS_LOCKED),
                                      xkb_state_serialize_layout(a->xkb_state, XKB_STATE_LAYOUT_EFFECTIVE));
}

static void send_key(struct app *a, uint32_t code, uint32_t state) {
    if (code == 0 || code >= MAX_KEYS) return;
    bool down = state != 0;
    if (a->keys_down[code] == down) return;
    a->keys_down[code] = down;
    xkb_state_update_key(a->xkb_state, code + 8, down ? XKB_KEY_DOWN : XKB_KEY_UP);
    zwp_virtual_keyboard_v1_key(a->vkb, now_ms(), code, down ? 1 : 0);
    send_modifiers(a);
}

static void send_btn(struct app *a, uint32_t btn, uint32_t state) {
    if (btn < BTN_FIRST || btn >= BTN_FIRST + BTN_COUNT) return;
    bool down = state != 0;
    if (a->btns_down[btn - BTN_FIRST] == down) return;
    a->btns_down[btn - BTN_FIRST] = down;
    zwlr_virtual_pointer_v1_button(a->vptr, now_ms(), btn, down ? 1 : 0);
    zwlr_virtual_pointer_v1_frame(a->vptr);
}

static void release_all(struct app *a) {
    for (uint32_t i = 0; i < MAX_KEYS; i++)
        if (a->keys_down[i]) send_key(a, i, 0);
    for (uint32_t i = 0; i < BTN_COUNT; i++)
        if (a->btns_down[i]) send_btn(a, BTN_FIRST + i, 0);
}

static void cursor_enter(void *d, struct ext_image_copy_capture_cursor_session_v1 *s) {
    (void)s;
    ((struct cursor *)d)->visible = true;
}
static void cursor_leave(void *d, struct ext_image_copy_capture_cursor_session_v1 *s) {
    (void)s;
    ((struct cursor *)d)->visible = false;
}
static void cursor_position(void *d, struct ext_image_copy_capture_cursor_session_v1 *s, int32_t x, int32_t y) {
    struct cursor *c = d;
    (void)s;
    c->x = x;
    c->y = y;
    c->moved = true;
    c->reported = c->synced;
}
static void cursor_hotspot(void *d, struct ext_image_copy_capture_cursor_session_v1 *s, int32_t x, int32_t y) {
    struct cursor *c = d;
    (void)s;
    c->hot_x = x;
    c->hot_y = y;
}
static const struct ext_image_copy_capture_cursor_session_v1_listener cursor_listener = {
    .enter = cursor_enter,
    .leave = cursor_leave,
    .position = cursor_position,
    .hotspot = cursor_hotspot,
};

static bool cursor_frame(void *d) {
    struct cursor *c = d;
    c->has_image = c->new_image = true;
    return true;
}

struct sync {
    struct cursor *cursor;
    uint32_t motion;
};

static void motion_synced(void *data, struct wl_callback *callback, uint32_t serial) {
    struct sync *sync = data;
    (void)serial;
    sync->cursor->synced = sync->motion;
    sync->cursor->synced_at = now64();
    free(sync);
    wl_callback_destroy(callback);
}
static const struct wl_callback_listener sync_listener = {.done = motion_synced};

static void sync_motion(struct app *a) {
    if (a->motion == a->motion_asked) return;
    struct sync *sync = malloc(sizeof(*sync));
    if (!sync) return;
    *sync = (struct sync){&a->cursor, a->motion};
    a->motion_asked = a->motion;
    wl_callback_add_listener(wl_display_sync(a->display), &sync_listener, sync);
}

static void write_base64(const uint8_t *in, size_t len) {
    static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (size_t i = 0; i < len; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16 | (i + 1 < len ? (uint32_t)in[i + 1] << 8 : 0) | (i + 2 < len ? in[i + 2] : 0);
        putchar(digits[v >> 18]);
        putchar(digits[v >> 12 & 63]);
        putchar(i + 1 < len ? digits[v >> 6 & 63] : '=');
        putchar(i + 2 < len ? digits[v & 63] : '=');
    }
}

/* One line for each thing that changed since the last call: a picture, where it is, or that it's hidden. */
static void report_cursor(struct app *a) {
    struct cursor *c = &a->cursor;
    if (!c->session) return;
    if (c->visible && c->moved) capture_request(&c->capture);
    if (c->has_image && (c->new_image || c->hot_x != c->sent_hot_x || c->hot_y != c->sent_hot_y)) {
        struct bytes png = {0};
        const struct shm_image *image = &c->capture.image;
        if (png_encode(&png, image, 0, 0, image->width, image->height, true)) {
            printf("image %d %d %d %d ", image->width, image->height, c->hot_x, c->hot_y);
            write_base64(png.data, png.used);
            putchar('\n');
        }
        free(png.data);
        c->new_image = false;
        c->sent_hot_x = c->hot_x;
        c->sent_hot_y = c->hot_y;
    }
    if (c->reported != c->synced && now64() - c->synced_at >= SETTLE_MS) {
        c->reported = c->synced;
        c->moved = true;
    }
    if (c->visible && (c->moved || !c->was_visible)) printf("at %d %d %u\n", c->x, c->y, c->reported);
    else if (!c->visible && c->was_visible) puts("hidden");
    c->was_visible = c->visible;
    c->moved = false;
    fflush(stdout);
}

static void start_cursor(struct app *a, struct wl_output *output) {
    if (!output || !a->has_pointer || !a->shm || !a->sources || !a->copies) return;
    struct cursor *c = &a->cursor;
    struct ext_image_capture_source_v1 *source = ext_output_image_capture_source_manager_v1_create_source(a->sources, output);
    c->session = ext_image_copy_capture_manager_v1_create_pointer_cursor_session(a->copies, source, wl_seat_get_pointer(a->seat));
    ext_image_copy_capture_cursor_session_v1_add_listener(c->session, &cursor_listener, c);
    c->capture.shm = a->shm;
    c->capture.on_frame = cursor_frame;
    c->capture.data = c;
    capture_start(&c->capture, ext_image_copy_capture_cursor_session_v1_get_capture_session(c->session));
}

static void axis(struct app *a, uint32_t source, uint32_t which, double value, int notches) {
    zwlr_virtual_pointer_v1_axis_source(a->vptr, source);
    if (notches) zwlr_virtual_pointer_v1_axis_discrete(a->vptr, now_ms(), which, wl_fixed_from_double(value), notches);
    else if (value != 0) zwlr_virtual_pointer_v1_axis(a->vptr, now_ms(), which, wl_fixed_from_double(value));
    else zwlr_virtual_pointer_v1_axis_stop(a->vptr, now_ms(), which);
    zwlr_virtual_pointer_v1_frame(a->vptr);
}

static void handle_line(struct app *a, const char *line) {
    double dx, dy, val;
    uint32_t x, y, w, h, n, st;
    int notches;
    switch (line[0]) {
    case 'm':
        if (sscanf(line + 1, "%lf %lf %u", &dx, &dy, &n) == 3) {
            zwlr_virtual_pointer_v1_motion(a->vptr, now_ms(), wl_fixed_from_double(dx), wl_fixed_from_double(dy));
            zwlr_virtual_pointer_v1_frame(a->vptr);
            a->motion = n;
        }
        break;
    case 'a':
        if (sscanf(line + 1, "%u %u %u %u", &x, &y, &w, &h) == 4 && w > 0 && h > 0 && x <= w && y <= h) {
            zwlr_virtual_pointer_v1_motion_absolute(a->vptr, now_ms(), x, y, w, h);
            zwlr_virtual_pointer_v1_frame(a->vptr);
        }
        break;
    case 'b':
        if (sscanf(line + 1, "%u %u", &n, &st) == 2) send_btn(a, n, st);
        break;
    case 'w':
        if (sscanf(line + 1, "%u %d", &n, &notches) == 2 && n <= 1 && notches)
            axis(a, WL_POINTER_AXIS_SOURCE_WHEEL, n, notches * NOTCH, notches);
        break;
    case 's':
        if (sscanf(line + 1, "%u %lf", &n, &val) == 2 && n <= 1) axis(a, WL_POINTER_AXIS_SOURCE_FINGER, n, val, 0);
        break;
    case 'k':
        if (sscanf(line + 1, "%u %u", &n, &st) == 2) send_key(a, n, st);
        break;
    case 'r':
        release_all(a);
        break;
    }
}

int main(int argc, char **argv) {
    const char *want_output = NULL;
    bool report = false;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--output") == 0 && i + 1 < argc) {
            want_output = argv[++i];
        } else if (strcmp(argv[i], "--cursor") == 0) {
            report = true;
        } else {
            fprintf(stderr, "usage: wl-input-bridge [--output NAME] [--cursor]\n");
            return 2;
        }
    }

    struct sigaction sa = {.sa_handler = on_signal};
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    // Signals stay blocked except inside ppoll, so one can't land between the flag check and the wait.
    sigset_t blocked, unblocked;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGTERM);
    sigaddset(&blocked, SIGINT);
    sigaddset(&blocked, SIGHUP);
    sigprocmask(SIG_BLOCK, &blocked, &unblocked);

    struct app a;
    memset(&a, 0, sizeof(a));
    a.display = wl_display_connect(NULL);
    if (!a.display) {
        fprintf(stderr, "wl-input-bridge: failed to connect to Wayland display\n");
        return 1;
    }
    struct wl_registry *registry = wl_display_get_registry(a.display);
    wl_registry_add_listener(registry, &registry_listener, &a);
    wl_display_roundtrip(a.display);
    wl_display_roundtrip(a.display);

    if (!a.seat || !a.vptr_mgr || !a.vkb_mgr) {
        fprintf(stderr, "wl-input-bridge: compositor lacks a seat, virtual pointer or virtual keyboard\n");
        return 1;
    }

    struct wl_output *bound = NULL;
    if (want_output) {
        for (int i = 0; i < a.n_outputs; i++)
            if (strcmp(a.outputs[i].name, want_output) == 0) bound = a.outputs[i].wl;
        if (!bound) fprintf(stderr, "wl-input-bridge: output %s not found; absolute motion spans the layout\n", want_output);
    }
    if (bound && a.vptr_mgr_version >= 2)
        a.vptr = zwlr_virtual_pointer_manager_v1_create_virtual_pointer_with_output(a.vptr_mgr, a.seat, bound);
    else
        a.vptr = zwlr_virtual_pointer_manager_v1_create_virtual_pointer(a.vptr_mgr, a.seat);
    a.vkb = zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(a.vkb_mgr, a.seat);
    if (init_keymap(&a) < 0) {
        fprintf(stderr, "wl-input-bridge: failed to build the keymap\n");
        return 1;
    }
    if (wl_display_roundtrip(a.display) < 0) {
        fprintf(stderr, "wl-input-bridge: compositor refused the virtual devices\n");
        return 1;
    }
    // The virtual pointer above gives the seat its pointer.
    if (report) start_cursor(&a, bound);
    if (wl_display_roundtrip(a.display) < 0) {
        fprintf(stderr, "wl-input-bridge: compositor refused to report its cursor\n");
        return 1;
    }
    fprintf(stderr, "wl-input-bridge: ready%s\n", a.cursor.session ? " with cursor" : "");

    int wl_fd = wl_display_get_fd(a.display);
    fcntl(STDIN_FILENO, F_SETFL, fcntl(STDIN_FILENO, F_GETFL, 0) | O_NONBLOCK);

    char buf[4096];
    size_t used = 0;
    bool running = true;
    while (running && !stop_requested) {
        bool display_failed = false;
        while (wl_display_prepare_read(a.display) != 0) {
            if (wl_display_dispatch_pending(a.display) < 0) {
                display_failed = true;
                break;
            }
        }
        if (display_failed) break;
        if (a.cursor.session) {
            report_cursor(&a);
            sync_motion(&a);
        }
        wl_display_flush(a.display);

        struct pollfd fds[2] = {{.fd = STDIN_FILENO, .events = POLLIN}, {.fd = wl_fd, .events = POLLIN}};
        struct timespec settle = {.tv_nsec = 10 * 1000 * 1000};
        bool settling = a.cursor.session && a.cursor.reported != a.cursor.synced;
        if (ppoll(fds, 2, settling ? &settle : NULL, &unblocked) < 0) {
            wl_display_cancel_read(a.display);
            if (errno == EINTR) continue;
            break;
        }
        if (fds[1].revents & POLLIN) {
            if (wl_display_read_events(a.display) < 0 || wl_display_dispatch_pending(a.display) < 0) break;
        } else {
            wl_display_cancel_read(a.display);
        }
        if (fds[1].revents & (POLLHUP | POLLERR)) break;

        if (fds[0].revents & (POLLIN | POLLHUP)) {
            for (;;) {
                ssize_t n = read(STDIN_FILENO, buf + used, sizeof(buf) - 1 - used);
                if (n > 0) {
                    used += (size_t)n;
                    buf[used] = '\0';
                    char *start = buf, *nl;
                    while ((nl = strchr(start, '\n')) != NULL) {
                        *nl = '\0';
                        handle_line(&a, start);
                        start = nl + 1;
                    }
                    size_t rem = (size_t)(buf + used - start);
                    if (rem == sizeof(buf) - 1) rem = 0;
                    memmove(buf, start, rem);
                    used = rem;
                } else if (n == 0 || (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
                    running = false;
                    break;
                } else {
                    break;
                }
            }
            wl_display_flush(a.display);
        }
    }

    release_all(&a);
    wl_display_roundtrip(a.display);
    zwlr_virtual_pointer_v1_destroy(a.vptr);
    zwp_virtual_keyboard_v1_destroy(a.vkb);
    wl_display_roundtrip(a.display);
    wl_display_disconnect(a.display);
    return 0;
}
