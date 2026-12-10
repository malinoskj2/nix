#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#include <wayland-client.h>
#include <xkbcommon/xkbcommon.h>

#include "virtual-keyboard-unstable-v1-client-protocol.h"
#include "wlr-virtual-pointer-unstable-v1-client-protocol.h"

#define MAX_KEYS 512
#define BTN_FIRST 272
#define BTN_COUNT 8
#define MAX_OUTPUTS 16

struct output {
    struct wl_output *wl;
    char name[128];
};

struct app {
    struct wl_display *display;
    struct wl_seat *seat;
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

static void registry_global(void *data, struct wl_registry *reg, uint32_t name, const char *interface,
                            uint32_t version) {
    struct app *a = data;
    if (strcmp(interface, wl_seat_interface.name) == 0 && !a->seat) {
        a->seat = wl_registry_bind(reg, name, &wl_seat_interface, 1);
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

static void handle_line(struct app *a, const char *line) {
    double dx, dy, val;
    uint32_t x, y, w, h, n, st;
    switch (line[0]) {
    case 'm':
        if (sscanf(line + 1, "%lf %lf", &dx, &dy) == 2) {
            zwlr_virtual_pointer_v1_motion(a->vptr, now_ms(), wl_fixed_from_double(dx), wl_fixed_from_double(dy));
            zwlr_virtual_pointer_v1_frame(a->vptr);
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
    case 's':
        if (sscanf(line + 1, "%u %lf", &n, &val) == 2 && n <= 1) {
            zwlr_virtual_pointer_v1_axis_source(a->vptr, WL_POINTER_AXIS_SOURCE_WHEEL);
            zwlr_virtual_pointer_v1_axis(a->vptr, now_ms(), n, wl_fixed_from_double(val));
            zwlr_virtual_pointer_v1_frame(a->vptr);
        }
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
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--output") == 0 && i + 1 < argc) {
            want_output = argv[++i];
        } else {
            fprintf(stderr, "usage: wl-input-bridge [--output NAME]\n");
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
    fprintf(stderr, "wl-input-bridge: ready\n");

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
        wl_display_flush(a.display);

        struct pollfd fds[2] = {{.fd = STDIN_FILENO, .events = POLLIN}, {.fd = wl_fd, .events = POLLIN}};
        if (ppoll(fds, 2, NULL, &unblocked) < 0) {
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
