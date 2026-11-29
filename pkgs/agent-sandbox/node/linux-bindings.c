#define _GNU_SOURCE
#include <errno.h>
#include <node_api.h>
#include <sys/file.h>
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

static napi_value try_lock(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1], result;
    int32_t fd;
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
        argc != 1 || napi_get_value_int32(env, argv[0], &fd) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected a file descriptor");
        return NULL;
    }
    int status;
    do {
        status = flock(fd, LOCK_EX | LOCK_NB);
    } while (status < 0 && errno == EINTR);
    if (status < 0 && errno != EWOULDBLOCK) {
        napi_throw_error(env, NULL, "Cannot lock sandbox preview ports");
        return NULL;
    }
    if (napi_get_boolean(env, status == 0, &result) != napi_ok)
        return NULL;
    return result;
}

NAPI_MODULE_INIT() {
    napi_value function;
    if (napi_create_function(env, "peerPid", NAPI_AUTO_LENGTH, peer_pid, NULL, &function) != napi_ok ||
        napi_set_named_property(env, exports, "peerPid", function) != napi_ok)
        return NULL;
    if (napi_create_function(env, "tryLock", NAPI_AUTO_LENGTH, try_lock, NULL, &function) != napi_ok ||
        napi_set_named_property(env, exports, "tryLock", function) != napi_ok)
        return NULL;
    return exports;
}
