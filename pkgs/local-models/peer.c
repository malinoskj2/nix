#define _GNU_SOURCE
#include <node_api.h>
#include <sys/socket.h>

static napi_value peer_pid(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1], result;
    int32_t fd;
    struct ucred credentials;
    socklen_t length = sizeof(credentials);

    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
        argc != 1 || napi_get_value_int32(env, argv[0], &fd) != napi_ok ||
        getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &credentials, &length) != 0 ||
        length != sizeof(credentials)) {
        napi_throw_error(env, NULL, "Cannot read Unix socket peer credentials");
        return NULL;
    }
    if (napi_create_int32(env, credentials.pid, &result) != napi_ok) {
        napi_throw_error(env, NULL, "Cannot return Unix socket peer PID");
        return NULL;
    }
    return result;
}

NAPI_MODULE_INIT() {
    napi_value function;
    if (napi_create_function(env, "peerPid", NAPI_AUTO_LENGTH, peer_pid, NULL, &function) != napi_ok ||
        napi_set_named_property(env, exports, "peerPid", function) != napi_ok) {
        return NULL;
    }
    return exports;
}
