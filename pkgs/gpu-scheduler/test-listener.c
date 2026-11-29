#define _GNU_SOURCE
#include <fcntl.h>
#include <errno.h>
#include <string.h>

#include <node_api.h>

static napi_value listener_fd(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1;
    int32_t fd;
    void *normalize;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, &normalize) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, arg, &fd) != napi_ok || fd < 0) {
        napi_throw_type_error(env, NULL, "Expected a listener descriptor");
        return NULL;
    }
    int status;
    if (normalize) {
        int flags = fcntl(fd, F_GETFL);
        status = flags < 0 ? -1 : fcntl(fd, F_SETFL, flags & ~O_NONBLOCK);
    } else {
        status = fcntl(fd, F_DUPFD_CLOEXEC, 0);
    }
    if (status < 0) {
        napi_throw_error(env, NULL, strerror(errno));
        return NULL;
    }
    napi_create_int32(env, status, &result);
    return result;
}

static napi_value init(napi_env env, napi_value exports) {
    static int normalize;
    const napi_property_descriptor methods[] = {
        { .utf8name = "duplicate", .method = listener_fd },
        { .utf8name = "setBlocking", .method = listener_fd, .data = &normalize },
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
