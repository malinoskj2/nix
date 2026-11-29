#define _GNU_SOURCE
#include <fcntl.h>
#include <node_api.h>
#include <sys/socket.h>

static int socket_fd(napi_env env, napi_callback_info info) {
    napi_value argument;
    size_t argc = 1;
    int32_t fd;

    if (napi_get_cb_info(env, info, &argc, &argument, NULL, NULL) != napi_ok ||
        argc != 1 || napi_get_value_int32(env, argument, &fd) != napi_ok) {
        return -1;
    }
    return fd;
}

static napi_value peer_pid(napi_env env, napi_callback_info info) {
    struct ucred credentials;
    socklen_t length = sizeof(credentials);
    napi_value result;
    if (getsockopt(socket_fd(env, info), SOL_SOCKET, SO_PEERCRED, &credentials, &length) == 0) {
        napi_create_int32(env, credentials.pid, &result);
    } else {
        napi_get_null(env, &result);
    }
    return result;
}

static napi_value duplicate(napi_env env, napi_callback_info info) {
    int fd = fcntl(socket_fd(env, info), F_DUPFD_CLOEXEC, 0);
    napi_value result;
    napi_create_int32(env, fd, &result);
    return result;
}

NAPI_MODULE_INIT() {
    const napi_property_descriptor properties[] = {
        { .utf8name = "peerPid", .method = peer_pid },
        { .utf8name = "duplicate", .method = duplicate },
    };
    napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
    return exports;
}
