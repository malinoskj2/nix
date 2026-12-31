#ifndef WL_CAPTURE_H
#define WL_CAPTURE_H

#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#include <png.h>
#include <wayland-client.h>

#include "ext-image-capture-source-v1-client-protocol.h"
#include "ext-image-copy-capture-v1-client-protocol.h"

#define CAPTURE_MAX_EXTENT 16384

struct shm_image {
    struct wl_buffer *buffer;
    uint8_t *data;
    size_t size;
    int width, height, stride, bpp;
    uint32_t format;
};

/* The 8-bit layouts this reads: bytes a pixel, or 0. */
static inline int format_bpp(uint32_t format) {
    switch (format) {
    case WL_SHM_FORMAT_ARGB8888:
    case WL_SHM_FORMAT_XRGB8888:
    case WL_SHM_FORMAT_ABGR8888:
    case WL_SHM_FORMAT_XBGR8888:
        return 4;
    case WL_SHM_FORMAT_RGB888:
    case WL_SHM_FORMAT_BGR888:
        return 3;
    default:
        return 0;
    }
}

static inline bool format_blue_first(uint32_t format) {
    return format == WL_SHM_FORMAT_ARGB8888 || format == WL_SHM_FORMAT_XRGB8888 || format == WL_SHM_FORMAT_RGB888;
}

static inline bool format_has_alpha(uint32_t format) {
    return format == WL_SHM_FORMAT_ARGB8888 || format == WL_SHM_FORMAT_ABGR8888;
}

static inline void shm_image_free(struct shm_image *image) {
    if (image->buffer) wl_buffer_destroy(image->buffer);
    if (image->data) munmap(image->data, image->size);
    memset(image, 0, sizeof(*image));
}

static inline bool shm_image_alloc(struct shm_image *image, struct wl_shm *shm, int width, int height, uint32_t format) {
    shm_image_free(image);
    if (width <= 0 || height <= 0 || width > CAPTURE_MAX_EXTENT || height > CAPTURE_MAX_EXTENT) return false;
    int bpp = format_bpp(format);
    size_t size = (size_t)width * (size_t)bpp * (size_t)height;
    if (!size || size > INT32_MAX) return false;
    int fd = memfd_create("wl-capture", MFD_CLOEXEC);
    if (fd < 0) return false;
    if (ftruncate(fd, (off_t)size) < 0) {
        close(fd);
        return false;
    }
    void *data = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (data == MAP_FAILED) {
        close(fd);
        return false;
    }
    struct wl_shm_pool *pool = wl_shm_create_pool(shm, fd, (int32_t)size);
    image->buffer = wl_shm_pool_create_buffer(pool, 0, width, height, width * bpp, format);
    wl_shm_pool_destroy(pool);
    close(fd);
    image->data = data;
    image->size = size;
    image->width = width;
    image->height = height;
    image->stride = width * bpp;
    image->bpp = bpp;
    image->format = format;
    return true;
}

struct bytes {
    uint8_t *data;
    size_t used, size;
    bool failed;
};

static inline void bytes_add(struct bytes *out, const void *data, size_t len) {
    if (out->failed) return;
    if (out->used + len > out->size) {
        size_t size = out->size ? out->size : 65536;
        while (size < out->used + len) size *= 2;
        uint8_t *grown = realloc(out->data, size);
        if (!grown) {
            out->failed = true;
            return;
        }
        out->data = grown;
        out->size = size;
    }
    memcpy(out->data + out->used, data, len);
    out->used += len;
}

static inline void png_to_bytes(png_structp png, png_bytep data, png_size_t len) {
    bytes_add(png_get_io_ptr(png), data, len);
}
static inline void png_no_flush(png_structp png) { (void)png; }

/* Appends the rectangle as a PNG: RGB for opaque pictures, straight-alpha RGBA for cursors. */
static inline bool png_encode(struct bytes *out, const struct shm_image *image, int x, int y, int w, int h, bool alpha) {
    int channels = alpha ? 4 : 3;
    uint8_t *volatile row = malloc((size_t)w * (size_t)channels);
    png_structp png = png_create_write_struct(PNG_LIBPNG_VER_STRING, NULL, NULL, NULL);
    png_infop info = png ? png_create_info_struct(png) : NULL;
    if (!row || !info || setjmp(png_jmpbuf(png))) {
        if (png) png_destroy_write_struct(&png, info ? &info : NULL);
        free(row);
        return false;
    }
    png_set_write_fn(png, out, png_to_bytes, png_no_flush);
    png_set_IHDR(png, info, (png_uint_32)w, (png_uint_32)h, 8, alpha ? PNG_COLOR_TYPE_RGBA : PNG_COLOR_TYPE_RGB,
                 PNG_INTERLACE_NONE, PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
    png_set_compression_level(png, 1);
    png_set_filter(png, 0, PNG_FILTER_SUB);
    png_write_info(png, info);
    int red = format_blue_first(image->format) ? 2 : 0;
    for (int r = 0; r < h; r++) {
        const uint8_t *in = image->data + (size_t)(y + r) * (size_t)image->stride + (size_t)x * (size_t)image->bpp;
        uint8_t *to = row;
        for (int c = 0; c < w; c++, in += image->bpp, to += channels) {
            uint8_t rgb[3] = {in[red], in[1], in[2 - red]};
            if (alpha) {
                uint8_t a = format_has_alpha(image->format) ? in[3] : 255;
                for (int i = 0; i < 3; i++) {
                    unsigned v = a ? (rgb[i] * 255u + a / 2u) / a : 0;
                    rgb[i] = v > 255 ? 255 : (uint8_t)v;
                }
                to[3] = a;
            }
            memcpy(to, rgb, 3);
        }
        png_write_row(png, row);
    }
    png_write_end(png, NULL);
    png_destroy_write_struct(&png, &info);
    free(row);
    return !out->failed;
}

/*
 * One capture session that always has a frame asked for, so the compositor answers with the next
 * change. `on_frame` sees each finished frame; returning false holds the next request until
 * capture_request is called.
 */
struct capture {
    struct wl_shm *shm;
    struct ext_image_copy_capture_session_v1 *session;
    struct ext_image_copy_capture_frame_v1 *frame;
    struct shm_image image;
    uint32_t next_width, next_height, next_format;
    bool have_format, constraining, constrained, stopped, resized;
    int failures;
    unsigned requests;
    void (*on_damage)(void *data, int x, int y, int w, int h);
    bool (*on_frame)(void *data);
    void *data;
};

static inline void capture_request(struct capture *c);

static inline void capture_frame_transform(void *d, struct ext_image_copy_capture_frame_v1 *f, uint32_t t) {
    (void)d; (void)f; (void)t;
}
static inline void capture_frame_damage(void *d, struct ext_image_copy_capture_frame_v1 *f, int32_t x, int32_t y, int32_t w,
                                        int32_t h) {
    struct capture *c = d;
    (void)f;
    if (c->on_damage) c->on_damage(c->data, x, y, w, h);
}
static inline void capture_frame_time(void *d, struct ext_image_copy_capture_frame_v1 *f, uint32_t hi, uint32_t lo, uint32_t ns) {
    (void)d; (void)f; (void)hi; (void)lo; (void)ns;
}
static inline void capture_frame_ready(void *d, struct ext_image_copy_capture_frame_v1 *f) {
    struct capture *c = d;
    ext_image_copy_capture_frame_v1_destroy(f);
    c->frame = NULL;
    c->failures = 0;
    if (c->on_frame(c->data)) capture_request(c);
}
static inline void capture_frame_failed(void *d, struct ext_image_copy_capture_frame_v1 *f, uint32_t reason) {
    struct capture *c = d;
    ext_image_copy_capture_frame_v1_destroy(f);
    c->frame = NULL;
    /* Hyprland answers this way while there's no picture to copy; a session that is over says so itself.
     * The next constraints or the caller ask again. */
    if (reason == EXT_IMAGE_COPY_CAPTURE_FRAME_V1_FAILURE_REASON_STOPPED) return;
    /* A size change sends new constraints, which ask again; anything else is tried a few times. */
    if (reason == EXT_IMAGE_COPY_CAPTURE_FRAME_V1_FAILURE_REASON_BUFFER_CONSTRAINTS && c->image.width == (int)c->next_width &&
        c->image.height == (int)c->next_height)
        c->failures++;
    if (reason == EXT_IMAGE_COPY_CAPTURE_FRAME_V1_FAILURE_REASON_UNKNOWN) c->failures++;
    if (c->failures > 20) c->stopped = true;
    else capture_request(c);
}
static const struct ext_image_copy_capture_frame_v1_listener capture_frame_listener = {
    .transform = capture_frame_transform,
    .damage = capture_frame_damage,
    .presentation_time = capture_frame_time,
    .ready = capture_frame_ready,
    .failed = capture_frame_failed,
};

static inline void capture_request(struct capture *c) {
    if (c->frame || c->stopped || !c->constrained || !c->next_width || !c->next_height || !c->have_format) return;
    if (!c->image.buffer || c->image.width != (int)c->next_width || c->image.height != (int)c->next_height ||
        c->image.format != c->next_format) {
        if (!shm_image_alloc(&c->image, c->shm, (int)c->next_width, (int)c->next_height, c->next_format)) {
            c->stopped = true;
            return;
        }
        c->resized = true;
    }
    c->frame = ext_image_copy_capture_session_v1_create_frame(c->session);
    ext_image_copy_capture_frame_v1_add_listener(c->frame, &capture_frame_listener, c);
    ext_image_copy_capture_frame_v1_attach_buffer(c->frame, c->image.buffer);
    ext_image_copy_capture_frame_v1_damage_buffer(c->frame, 0, 0, c->image.width, c->image.height);
    ext_image_copy_capture_frame_v1_capture(c->frame);
    c->requests++;
}

/* The size and formats of one round come in any order and end with `done`. */
static inline void capture_constraints(struct capture *c) {
    if (c->constraining) return;
    c->constraining = true;
    c->have_format = false;
}
static inline void capture_size(void *d, struct ext_image_copy_capture_session_v1 *s, uint32_t w, uint32_t h) {
    struct capture *c = d;
    (void)s;
    capture_constraints(c);
    c->next_width = w;
    c->next_height = h;
}
static inline void capture_shm_format(void *d, struct ext_image_copy_capture_session_v1 *s, uint32_t format) {
    struct capture *c = d;
    (void)s;
    capture_constraints(c);
    if (!format_bpp(format) || (c->have_format && !(format_has_alpha(format) && !format_has_alpha(c->next_format)))) return;
    c->next_format = format;
    c->have_format = true;
}
static inline void capture_dmabuf_device(void *d, struct ext_image_copy_capture_session_v1 *s, struct wl_array *a) {
    (void)d; (void)s; (void)a;
}
static inline void capture_dmabuf_format(void *d, struct ext_image_copy_capture_session_v1 *s, uint32_t f, struct wl_array *a) {
    (void)d; (void)s; (void)f; (void)a;
}
static inline void capture_done(void *d, struct ext_image_copy_capture_session_v1 *s) {
    struct capture *c = d;
    (void)s;
    c->constraining = false;
    c->constrained = true;
    c->failures = 0;
    if (c->next_width && c->next_height && !c->have_format)
        fprintf(stderr, "wl-capture: the compositor offers no 8-bit RGB format\n");
    capture_request(c);
}
static inline void capture_stopped(void *d, struct ext_image_copy_capture_session_v1 *s) {
    struct capture *c = d;
    (void)s;
    c->stopped = true;
}
static const struct ext_image_copy_capture_session_v1_listener capture_session_listener = {
    .buffer_size = capture_size,
    .shm_format = capture_shm_format,
    .dmabuf_device = capture_dmabuf_device,
    .dmabuf_format = capture_dmabuf_format,
    .done = capture_done,
    .stopped = capture_stopped,
};

static inline void capture_start(struct capture *c, struct ext_image_copy_capture_session_v1 *session) {
    c->session = session;
    ext_image_copy_capture_session_v1_add_listener(session, &capture_session_listener, c);
}

static inline bool write_all(int fd, const void *data, size_t len) {
    const uint8_t *at = data;
    while (len) {
        ssize_t n = write(fd, at, len);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        at += n;
        len -= (size_t)n;
    }
    return true;
}

#endif
