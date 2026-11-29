#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <node_api.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <syslog.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#include <crypt.h>

#define OSError(operation) failure(env, "OSError", operation, errno)
#define NAPI(call) do { \
    if ((call) != napi_ok) { \
        napi_throw_type_error(env, NULL, #call); \
        return NULL; \
    } \
} while (0)

static napi_value failure(napi_env env, const char *name, const char *operation, int error)
{
    char message[512];
    if (error)
        snprintf(message, sizeof(message), "%s: %s", operation, strerror(error));
    else
        snprintf(message, sizeof(message), "%s", operation);

    napi_value text, tag, exception;
    NAPI(napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text));
    NAPI(napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &tag));
    NAPI(napi_create_error(env, NULL, text, &exception));
    NAPI(napi_set_named_property(env, exception, "name", tag));
    NAPI(napi_throw(env, exception));
    return NULL;
}

static napi_value harden(napi_env env, napi_callback_info info)
{
    (void)info;
    const struct rlimit no_core = {0, 0};
    if (setrlimit(RLIMIT_CORE, &no_core) < 0)
        return OSError("setrlimit(RLIMIT_CORE)");
    if (prctl(PR_SET_DUMPABLE, 0L, 0L, 0L, 0L) < 0)
        return OSError("prctl(PR_SET_DUMPABLE)");
#ifndef SECRET_UNLOCK_FIXTURE
    /* V8 reserves large arenas. Lock their pages as they become resident. */
    if (mlockall(MCL_CURRENT | MCL_FUTURE | MCL_ONFAULT) < 0)
        return OSError("mlockall");
#endif

    umask(0077);
    if (geteuid() == 0) {
        pid_t supervisor = getppid();
        int parent_death_signal = 0;
        if (prctl(PR_GET_PDEATHSIG, &parent_death_signal, 0L, 0L, 0L) < 0)
            return OSError("prctl(PR_GET_PDEATHSIG)");
        if (setresgid(0, 0, 0) < 0)
            return OSError("setresgid");
        if (setresuid(0, 0, 0) < 0)
            return OSError("setresuid");
        if (prctl(PR_SET_DUMPABLE, 0L, 0L, 0L, 0L) < 0)
            return OSError("prctl(PR_SET_DUMPABLE)");
        // Credential changes can clear the launcher child's parent-death signal.
        if (parent_death_signal != 0) {
            if (prctl(PR_SET_PDEATHSIG, (long)parent_death_signal, 0L, 0L, 0L) < 0)
                return OSError("prctl(PR_SET_PDEATHSIG)");
            if (getppid() != supervisor)
                _exit(0);
        }
    }

    napi_value result;
    NAPI(napi_get_undefined(env, &result));
    return result;
}

static napi_value exit_locked(napi_env env, napi_callback_info info)
{
    napi_value arg;
    size_t argc = 1;
    int32_t status;
    NAPI(napi_get_cb_info(env, info, &argc, &arg, NULL, NULL));
    NAPI(napi_get_value_int32(env, arg, &status));
    /* V8 teardown discards heap pages with MADV_DONTNEED, which rejects locked pages. */
    _exit(status);
}

static napi_value publish_stage(napi_env env, napi_callback_info info)
{
    napi_value args[3], result;
    size_t argc = 3, length;
    char directory[PATH_MAX], path[PATH_MAX];
    const char *data;
    NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    NAPI(napi_get_value_string_utf8(env, args[0], directory, sizeof(directory), NULL));
    NAPI(napi_get_value_string_utf8(env, args[1], path, sizeof(path), NULL));
    NAPI(napi_get_buffer_info(env, args[2], (void **)&data, &length));

    // The PAM watchdog may stop this operation. Only a completed stage is ever linked.
    int fd = open(directory, O_TMPFILE | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0)
        return OSError("open temporary stage");
    int error = 0;
    while (length > 0) {
        ssize_t written = write(fd, data, length);
        if (written < 0 && errno == EINTR)
            continue;
        if (written <= 0) {
            error = written < 0 ? errno : EIO;
            break;
        }
        data += written;
        length -= (size_t)written;
    }
    char source[64];
    snprintf(source, sizeof(source), "/proc/self/fd/%d", fd);
    if (!error && (fsync(fd) < 0 || linkat(AT_FDCWD, source, AT_FDCWD, path, AT_SYMLINK_FOLLOW) < 0))
        error = errno;
    if (close(fd) < 0 && !error)
        error = errno;
    if (error)
        return failure(env, "OSError", "publish staged key", error);
    NAPI(napi_get_undefined(env, &result));
    return result;
}

static napi_value lock_file(napi_env env, napi_callback_info info)
{
    napi_value args[2], result;
    size_t argc = 2;
    int32_t fd;
    bool wait;
    NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    NAPI(napi_get_value_int32(env, args[0], &fd));
    NAPI(napi_get_value_bool(env, args[1], &wait));

    int status;
    do {
        status = flock(fd, LOCK_EX | (wait ? 0 : LOCK_NB));
    } while (status < 0 && errno == EINTR);
    if (status < 0 && (wait || errno != EWOULDBLOCK))
        return OSError("flock");

    NAPI(napi_get_boolean(env, status == 0, &result));
    return result;
}

static int64_t monotonic_ms(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static int64_t deadline_ms(int timeout)
{
    return timeout < 0 ? -1 : monotonic_ms() + timeout;
}

static int wait_readable(int fd, int64_t deadline)
{
    struct pollfd watch = { .fd = fd, .events = POLLIN };
    while (true) {
        int64_t remaining = deadline < 0 ? -1 : deadline - monotonic_ms();
        if (deadline >= 0 && remaining <= 0) {
            errno = ETIMEDOUT;
            return -1;
        }
        int ready = poll(&watch, 1, (int)remaining);
        if (ready > 0)
            return 0;
        if (ready == 0) {
            errno = ETIMEDOUT;
            return -1;
        }
        if (errno != EINTR)
            return -1;
    }
}

static const int prompt_signals[] = { SIGHUP, SIGINT, SIGQUIT, SIGTERM };
static struct sigaction previous_signals[sizeof(prompt_signals) / sizeof(prompt_signals[0])];
static volatile sig_atomic_t terminal_fd = -1;
static struct termios terminal_state;

static void restore_terminal_on_signal(int signal)
{
    if (terminal_fd >= 0)
        tcsetattr(terminal_fd, TCSAFLUSH, &terminal_state);
    for (size_t i = 0; i < sizeof(prompt_signals) / sizeof(prompt_signals[0]); i++) {
        if (prompt_signals[i] == signal) {
            sigaction(signal, &previous_signals[i], NULL);
            kill(getpid(), signal);
            return;
        }
    }
}

static int begin_prompt(int fd, const char *prompt)
{
    if (tcgetattr(fd, &terminal_state) < 0)
        return -1;
    struct termios quiet = terminal_state;
    quiet.c_lflag &= ~ECHO;
    const struct sigaction restore = { .sa_handler = restore_terminal_on_signal };
    terminal_fd = fd;
    for (size_t i = 0; i < sizeof(prompt_signals) / sizeof(prompt_signals[0]); i++) {
        sigaction(prompt_signals[i], NULL, &previous_signals[i]);
        if (previous_signals[i].sa_handler != SIG_IGN)
            sigaction(prompt_signals[i], &restore, NULL);
    }
    return tcsetattr(fd, TCSAFLUSH, &quiet) < 0 || dprintf(fd, "%s", prompt) < 0 ? -1 : 0;
}

static int end_prompt(int fd)
{
    int error = 0;
    if (tcsetattr(fd, TCSAFLUSH, &terminal_state) < 0 || write(fd, "\n", 1) < 0)
        error = errno;
    terminal_fd = -1;
    for (size_t i = 0; i < sizeof(prompt_signals) / sizeof(prompt_signals[0]); i++)
        sigaction(prompt_signals[i], &previous_signals[i], NULL);
    return error;
}

static napi_value read_password(napi_env env, napi_callback_info info)
{
    napi_value args[5], length;
    size_t argc = 5, capacity, size = 0;
    int32_t fd, timeout;
    bool until_newline;
    char prompt[1024];
    unsigned char *buffer;
    NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    NAPI(napi_get_value_int32(env, args[0], &fd));
    NAPI(napi_get_buffer_info(env, args[1], (void **)&buffer, &capacity));
    NAPI(napi_get_value_bool(env, args[2], &until_newline));
    NAPI(napi_get_value_int32(env, args[3], &timeout));
    NAPI(napi_get_value_string_utf8(env, args[4], prompt, sizeof(prompt), NULL));

    if (*prompt && begin_prompt(fd, prompt) < 0) {
        int saved = errno;
        if (terminal_fd >= 0)
            end_prompt(fd);
        return failure(env, "OSError", "prompt", saved);
    }

    const int64_t deadline = deadline_ms(timeout);
    int error = 0;
    while (size < capacity) {
        if (wait_readable(fd, deadline) < 0) {
            error = errno;
            break;
        }
        ssize_t count = read(fd, buffer + size, 1);
        if (count < 0 && errno == EINTR)
            continue;
        if (count < 0) {
            error = errno;
            break;
        }
        if (count == 0)
            break;
        if (until_newline && buffer[size] == '\n') {
            buffer[size] = 0;
            break;
        }
        size++;
    }

    if (*prompt) {
        int restore_error = end_prompt(fd);
        if (!error)
            error = restore_error;
    }
    if (error == ETIMEDOUT)
        return failure(env, "TimeoutError", "read password", 0);
    if (error)
        return failure(env, "OSError", "read password", error);

    NAPI(napi_create_uint32(env, (uint32_t)size, &length));
    return length;
}

static int shadow_password(const char *user, const char *library, const char *password,
                           int64_t deadline)
{
    const char *path = "/etc/shadow";
#ifdef SECRET_UNLOCK_FIXTURE
    path = getenv("SECRET_UNLOCK_FIXTURE_SHADOW");
    if (!path) {
        errno = EINVAL;
        return -1;
    }
#endif
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0)
        return -1;
    struct stat stat;
    if (fstat(fd, &stat) < 0 || (S_ISFIFO(stat.st_mode) && wait_readable(fd, deadline) < 0)) {
        int saved = errno;
        close(fd);
        errno = saved;
        return -1;
    }
    FILE *shadow = fdopen(fd, "r");
    if (!shadow) {
        int saved = errno;
        close(fd);
        errno = saved;
        return -1;
    }

    char *line = NULL;
    size_t capacity = 0, user_length = strlen(user);
    int result = 0;
    int error = 0;
    while (true) {
        ssize_t size = getline(&line, &capacity, shadow);
        if (size < 0) {
            if (ferror(shadow)) {
                result = -1;
                error = errno;
            }
            break;
        }
        if ((size_t)size <= user_length || line[user_length] != ':' ||
            strncmp(line, user, user_length) != 0)
            continue;

        char *stored = line + user_length + 1;
        stored[strcspn(stored, ":\n")] = '\0';
        void *handle = dlopen(library, RTLD_NOW | RTLD_LOCAL);
        if (!handle) {
            result = -1;
            error = ENOENT;
            break;
        }
        char *(*crypt_r_fn)(const char *, const char *, struct crypt_data *) = dlsym(handle, "crypt_r");
        if (!crypt_r_fn) {
            result = -1;
            error = ENOSYS;
        } else {
            struct crypt_data state = {0};
            char *candidate = crypt_r_fn(password, stored, &state);
            result = candidate && strcmp(candidate, stored) == 0;
            explicit_bzero(&state, sizeof(state));
        }
        dlclose(handle);
        break;
    }

    if (line) {
        explicit_bzero(line, capacity);
        free(line);
    }
    fclose(shadow);
    if (deadline >= 0 && deadline <= monotonic_ms()) {
        errno = ETIMEDOUT;
        return -1;
    }
    errno = error;
    return result;
}

static napi_value matches_shadow(napi_env env, napi_callback_info info)
{
    napi_value args[4], result;
    size_t argc = 4, size;
    char user[256], library[4096], *password;
    int32_t timeout;
    NAPI(napi_get_cb_info(env, info, &argc, args, NULL, NULL));
    NAPI(napi_get_value_string_utf8(env, args[0], user, sizeof(user), NULL));
    NAPI(napi_get_value_string_utf8(env, args[1], library, sizeof(library), NULL));
    NAPI(napi_get_buffer_info(env, args[2], (void **)&password, &size));
    NAPI(napi_get_value_int32(env, args[3], &timeout));

    char phrase[4097];
    if (size >= sizeof(phrase))
        return failure(env, "ValueError", "password too long", 0);
    memcpy(phrase, password, size);
    phrase[size] = '\0';
    int matched = shadow_password(user, library, phrase, deadline_ms(timeout));
    explicit_bzero(phrase, sizeof(phrase));
    if (matched < 0 && errno == ETIMEDOUT)
        return failure(env, "TimeoutError", "read shadow", 0);
    if (matched < 0)
        return OSError("read shadow");
    NAPI(napi_get_boolean(env, matched != 0, &result));
    return result;
}

static napi_value log_notice(napi_env env, napi_callback_info info)
{
    napi_value message, result;
    size_t argc = 1;
    char text[512];
    NAPI(napi_get_cb_info(env, info, &argc, &message, NULL, NULL));
    NAPI(napi_get_value_string_utf8(env, message, text, sizeof(text), NULL));
#ifdef SECRET_UNLOCK_FIXTURE
    dprintf(STDERR_FILENO, "%s\n", text);
#else
    openlog("secret-unlock", 0, LOG_AUTH);
    syslog(LOG_NOTICE, "%s", text);
#endif
    NAPI(napi_get_undefined(env, &result));
    return result;
}

NAPI_MODULE_INIT()
{
    const napi_property_descriptor functions[] = {
        { "harden", NULL, harden, NULL, NULL, NULL, napi_default, NULL },
        { "exitLocked", NULL, exit_locked, NULL, NULL, NULL, napi_default, NULL },
        { "publishStage", NULL, publish_stage, NULL, NULL, NULL, napi_default, NULL },
        { "acquireLock", NULL, lock_file, NULL, NULL, NULL, napi_default, NULL },
        { "readPassword", NULL, read_password, NULL, NULL, NULL, napi_default, NULL },
        { "matchesShadow", NULL, matches_shadow, NULL, NULL, NULL, napi_default, NULL },
        { "logNotice", NULL, log_notice, NULL, NULL, NULL, napi_default, NULL },
    };
    NAPI(napi_define_properties(env, exports, sizeof(functions) / sizeof(functions[0]), functions));
    return exports;
}
