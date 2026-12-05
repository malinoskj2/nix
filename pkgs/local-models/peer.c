#define _GNU_SOURCE
#include <node_api.h>
#include <sys/socket.h>
#include <unistd.h>

#ifndef SO_PEERPIDFD
#define SO_PEERPIDFD 77
#endif

static napi_value fail(napi_env env, int pidfd, const char *message) {
    if (pidfd >= 0) close(pidfd);
    napi_throw_error(env, NULL, message);
    return NULL;
}

/* The pidfd pins the peer: while it is open, its PID can't name another process unless the peer is reaped,
 * which the pidfd's fdinfo then reports. */
static napi_value peer_credentials(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1], result, pid, uid, pidfd_value;
    int32_t fd;
    int pidfd = -1;
    struct ucred credentials;
    socklen_t length = sizeof(credentials);
    socklen_t pidfd_length = sizeof(pidfd);

    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
        argc != 1 || napi_get_value_int32(env, argv[0], &fd) != napi_ok ||
        getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &credentials, &length) != 0 ||
        length != sizeof(credentials)) {
        return fail(env, -1, "Cannot read Unix socket peer credentials");
    }
    if (getsockopt(fd, SOL_SOCKET, SO_PEERPIDFD, &pidfd, &pidfd_length) != 0 ||
        pidfd_length != sizeof(pidfd) || pidfd < 0) {
        return fail(env, pidfd, "Cannot pin the Unix socket peer process");
    }
    if (napi_create_object(env, &result) != napi_ok ||
        napi_create_int32(env, credentials.pid, &pid) != napi_ok ||
        napi_create_uint32(env, credentials.uid, &uid) != napi_ok ||
        napi_create_int32(env, pidfd, &pidfd_value) != napi_ok ||
        napi_set_named_property(env, result, "pid", pid) != napi_ok ||
        napi_set_named_property(env, result, "uid", uid) != napi_ok ||
        napi_set_named_property(env, result, "pidfd", pidfd_value) != napi_ok) {
        return fail(env, pidfd, "Cannot return Unix socket peer credentials");
    }
    return result;
}

NAPI_MODULE_INIT() {
    napi_value function;
    if (napi_create_function(env, "peerCredentials", NAPI_AUTO_LENGTH, peer_credentials, NULL, &function) != napi_ok ||
        napi_set_named_property(env, exports, "peerCredentials", function) != napi_ok) {
        return NULL;
    }
    return exports;
}
