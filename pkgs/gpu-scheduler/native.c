#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/pidfd.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <node_api.h>

static napi_value system_error(napi_env env) {
    napi_throw_error(env, NULL, strerror(errno));
    return NULL;
}

static napi_value lock_file(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t argc = 2;
    int32_t fd;
    bool lock;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_value_int32(env, args[0], &fd) != napi_ok ||
        napi_get_value_bool(env, args[1], &lock) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected a file descriptor and lock flag");
        return NULL;
    }

    int status;
    do {
        status = flock(fd, lock ? LOCK_EX | LOCK_NB : LOCK_UN);
    } while (status == -1 && errno == EINTR);
    if (status == -1 && errno != EWOULDBLOCK)
        return system_error(env);
    napi_get_boolean(env, status == 0, &result);
    return result;
}

static napi_value guard_parent(napi_env env, napi_callback_info info) {
    napi_value args[2];
    size_t argc = 2;
    int32_t expected;
    bool merge_output;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_value_int32(env, args[0], &expected) != napi_ok ||
        napi_get_value_bool(env, args[1], &merge_output) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected a parent PID and merge-output flag");
        return NULL;
    }
    pid_t parent = expected ? expected : getppid();
    if (prctl(PR_SET_PDEATHSIG, SIGTERM, 0, 0, 0) == -1)
        return system_error(env);
    if (getppid() != parent)
        _exit(128 + SIGTERM);
    if (merge_output && dup2(STDOUT_FILENO, STDERR_FILENO) == -1)
        return system_error(env);
    return NULL;
}

static napi_value realtime_ns(napi_env env, napi_callback_info info) {
    (void)info;
    struct timespec time;
    if (clock_gettime(CLOCK_REALTIME, &time) == -1)
        return system_error(env);
    napi_value result;
    napi_create_bigint_uint64(env, (uint64_t)time.tv_sec * 1000000000 + time.tv_nsec, &result);
    return result;
}

static napi_value subreaper(napi_env env, napi_callback_info info) {
    (void)info;
    if (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == -1)
        return system_error(env);
    return NULL;
}

static napi_value reap(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1;
    int32_t pid;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, arg, &pid) != napi_ok || (pid <= 0 && pid != -1)) {
        napi_throw_type_error(env, NULL, "Expected a positive PID or -1");
        return NULL;
    }
    pid_t waited;
    do {
        waited = waitpid(pid, NULL, WNOHANG);
    } while ((waited == -1 && errno == EINTR) || (pid == -1 && waited > 0));
    if (waited == -1 && errno != ECHILD)
        return system_error(env);
    napi_get_boolean(env, waited != 0, &result);
    return result;
}

static napi_value child_alive(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1;
    int32_t pid;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, arg, &pid) != napi_ok || pid <= 0) {
        napi_throw_type_error(env, NULL, "Expected a positive PID");
        return NULL;
    }
    siginfo_t status = {0};
    int waited;
    do {
        waited = waitid(P_PID, (id_t)pid, &status, WEXITED | WNOHANG | WNOWAIT);
    } while (waited == -1 && errno == EINTR);
    if (waited == -1 && errno != ECHILD)
        return system_error(env);
    napi_get_boolean(env, waited == 0 && status.si_pid == 0, &result);
    return result;
}

static napi_value open_pidfd(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1;
    int32_t pid;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, arg, &pid) != napi_ok || pid <= 0) {
        napi_throw_type_error(env, NULL, "Expected a positive PID");
        return NULL;
    }
    napi_create_int32(env, syscall(SYS_pidfd_open, pid, 0), &result);
    return result;
}

static napi_value signal_group(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t argc = 2;
    int32_t fd, signal_number;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_value_int32(env, args[0], &fd) != napi_ok ||
        napi_get_value_int32(env, args[1], &signal_number) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected a pidfd and signal");
        return NULL;
    }
    int sent = syscall(SYS_pidfd_send_signal, fd, signal_number, NULL, PIDFD_SIGNAL_PROCESS_GROUP);
    if (sent == -1 && errno != ESRCH && errno != EINVAL && errno != ENOSYS)
        return system_error(env);
    napi_get_boolean(env, sent == 0 || errno == ESRCH, &result);
    return result;
}

static bool process_has_parent(pid_t pid, pid_t parent) {
    char path[64], line[1024], state;
    int ppid;
    snprintf(path, sizeof(path), "/proc/%d/stat", pid);
    FILE *stat = fopen(path, "re");
    if (!stat)
        return false;
    size_t length = fread(line, 1, sizeof(line) - 1, stat);
    fclose(stat);
    line[length] = '\0';
    char *name_end = strrchr(line, ')');
    return name_end && sscanf(name_end + 1, " %c %d", &state, &ppid) == 2 &&
        (ppid == parent || ppid == getpid());
}

static napi_value signal_child(napi_env env, napi_callback_info info) {
    napi_value args[4];
    size_t argc = 4;
    int32_t pid, signal_number, group, parent;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 4 ||
        napi_get_value_int32(env, args[0], &pid) != napi_ok || pid <= 0 ||
        napi_get_value_int32(env, args[1], &signal_number) != napi_ok ||
        napi_get_value_int32(env, args[2], &group) != napi_ok ||
        napi_get_value_int32(env, args[3], &parent) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected a child PID, signal, process group and parent PID");
        return NULL;
    }
    int fd = syscall(SYS_pidfd_open, pid, 0);
    if (fd == -1)
        return errno == ESRCH ? NULL : system_error(env);
    // Opening the handle before checking parentage protects against PID reuse.
    siginfo_t status = {0};
    int result;
    if (parent != 0) {
        result = 0;
        if (!process_has_parent(pid, parent))
            status.si_pid = pid;
    } else {
        do {
            result = waitid(P_PIDFD, fd, &status, WEXITED | WNOHANG | WNOWAIT);
        } while (result == -1 && errno == EINTR);
    }
    if (result == 0 && status.si_pid == 0 && (group == 0 || getpgid(pid) == group))
        result = syscall(SYS_pidfd_send_signal, fd, signal_number, NULL, 0);
    int failure = errno;
    close(fd);
    errno = failure;
    return result == -1 && errno != ESRCH && errno != ECHILD ? system_error(env) : NULL;
}

static napi_value peer_closed(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1;
    int32_t fd;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, arg, &fd) != napi_ok || fd < 0) {
        napi_throw_type_error(env, NULL, "Expected a socket descriptor");
        return NULL;
    }
    // A write-half close has no POLLHUP while the reader is still attached.
    struct pollfd socket = { .fd = fd };
    int polled;
    do {
        polled = poll(&socket, 1, 0);
    } while (polled == -1 && errno == EINTR);
    if (polled == -1)
        return system_error(env);
    napi_get_boolean(env, (socket.revents & (POLLHUP | POLLERR | POLLNVAL)) != 0, &result);
    return result;
}

// Search PATH without libc execvp's implicit shell fallback.
static void exec_search(char **argv) {
    if (strchr(argv[0], '/')) {
        execv(argv[0], argv);
        return;
    }
    const char *path = getenv("PATH");
    if (!path)
        path = "/bin:/usr/bin";
    int failure = ENOENT;
    while (true) {
        const char *end = strchr(path, ':');
        size_t length = end ? (size_t)(end - path) : strlen(path);
        char *file;
        if (asprintf(&file, "%.*s%s%s", (int)length, path, length ? "/" : "", argv[0]) < 0)
            return;
        execv(file, argv);
        int error = errno;
        free(file);
        if (failure == ENOENT && error != ENOTDIR)
            failure = error;
        if (!end)
            break;
        path = end + 1;
    }
    errno = failure;
}

static napi_value exec_path(napi_env env, napi_callback_info info) {
    napi_value args[2];
    size_t argc = 2;
    uint32_t count, fd_count;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_array_length(env, args[0], &count) != napi_ok || count == 0 ||
        napi_get_array_length(env, args[1], &fd_count) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected a nonempty command and inherited descriptors");
        return NULL;
    }
    char **argv = calloc((size_t)count + 1, sizeof(*argv));
    if (!argv)
        return system_error(env);
    int failure = EINVAL;
    for (uint32_t i = 0; i < count; i++) {
        napi_value item;
        size_t length;
        if (napi_get_element(env, args[0], i, &item) != napi_ok ||
            napi_get_value_string_utf8(env, item, NULL, 0, &length) != napi_ok)
            goto cleanup;
        argv[i] = malloc(length + 1);
        if (!argv[i]) {
            failure = errno;
            goto cleanup;
        }
        if (napi_get_value_string_utf8(env, item, argv[i], length + 1, NULL) != napi_ok)
            goto cleanup;
    }
    // Node marks all inherited descriptors close-on-exec during startup.
    for (uint32_t i = 0; i < fd_count; i++) {
        napi_value item;
        int32_t fd;
        if (napi_get_element(env, args[1], i, &item) != napi_ok ||
            napi_get_value_int32(env, item, &fd) != napi_ok)
            goto cleanup;
        if (fcntl(fd, F_SETFD, 0) == -1 && errno != EBADF) {
            failure = errno;
            goto cleanup;
        }
    }
    exec_search(argv);
    failure = errno;

cleanup:
    for (uint32_t i = 0; i < count; i++)
        free(argv[i]);
    free(argv);
    errno = failure;
    return system_error(env);
}

static napi_value init(napi_env env, napi_value exports) {
    const napi_property_descriptor methods[] = {
        { .utf8name = "lockFile", .method = lock_file },
        { .utf8name = "guardParent", .method = guard_parent },
        { .utf8name = "realtimeNs", .method = realtime_ns },
        { .utf8name = "subreaper", .method = subreaper },
        { .utf8name = "reap", .method = reap },
        { .utf8name = "childAlive", .method = child_alive },
        { .utf8name = "openPidfd", .method = open_pidfd },
        { .utf8name = "signalGroup", .method = signal_group },
        { .utf8name = "signalChild", .method = signal_child },
        { .utf8name = "peerClosed", .method = peer_closed },
        { .utf8name = "execPath", .method = exec_path },
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
