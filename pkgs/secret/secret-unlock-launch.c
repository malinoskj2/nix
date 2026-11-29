#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/pidfd.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/timerfd.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

static void timeout_notice(void)
{
#ifdef SECRET_UNLOCK_FIXTURE
    static const char message[] = "secret-unlock failed: TimeoutError\n";
    int flags = fcntl(STDERR_FILENO, F_GETFL);
    if (flags >= 0 && fcntl(STDERR_FILENO, F_SETFL, flags | O_NONBLOCK) == 0) {
        ssize_t written = write(STDERR_FILENO, message, sizeof(message) - 1);
        (void)written;
        fcntl(STDERR_FILENO, F_SETFL, flags);
    }
#else
    static const char message[] = "<37>secret-unlock: secret-unlock failed: TimeoutError";
    const struct sockaddr_un journal = { .sun_family = AF_UNIX, .sun_path = "/dev/log" };
    int fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd >= 0)
        sendto(fd, message, sizeof(message) - 1, MSG_NOSIGNAL,
               (const struct sockaddr *)&journal, sizeof(journal));
#endif
}

static int launch(char *const argv[])
{
    execv(SECRET_UNLOCK_NODE_WRAPPER, argv);
    return 1;
}

int main(int argc, char *argv[])
{
    if (argc < 2 || strcmp(argv[1], "pam") != 0) {
        launch(argv);
        fputs("secret-unlock: could not start Node\n", stderr);
        return 1;
    }

    sigset_t cancellation, inherited_mask;
    sigemptyset(&cancellation);
    sigaddset(&cancellation, SIGTERM);
    sigaddset(&cancellation, SIGINT);
    sigaddset(&cancellation, SIGHUP);
    sigaddset(&cancellation, SIGQUIT);
    if (sigprocmask(SIG_BLOCK, &cancellation, &inherited_mask) < 0)
        return 0;
    int signals = signalfd(-1, &cancellation, SFD_CLOEXEC | SFD_NONBLOCK);
    if (signals < 0)
        return 0;

    int timer = timerfd_create(CLOCK_MONOTONIC, TFD_CLOEXEC);
    const struct itimerspec limit = { .it_value = { .tv_sec = 30 } };
    if (timer < 0 || timerfd_settime(timer, 0, &limit, NULL) < 0)
        return 0;

    char parent[32];
    snprintf(parent, sizeof(parent), "%ld", (long)getppid());
    if (setenv("SECRET_UNLOCK_PAM_PARENT", parent, 1) < 0)
        return 0;

    if (signal(SIGCHLD, SIG_DFL) == SIG_ERR)
        return 0;
    pid_t supervisor = getpid();
    pid_t child = fork();
    if (child < 0)
        return 0;
    if (child == 0) {
        if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0L, 0L, 0L) < 0 ||
            getppid() != supervisor || setpgid(0, 0) < 0 ||
            sigprocmask(SIG_SETMASK, &inherited_mask, NULL) < 0)
            _exit(1);
        _exit(launch(argv));
    }

    // The child also sets its group so every provider inherits it before exec.
    setpgid(child, child);
    int child_fd = pidfd_open(child, 0);
    if (child_fd >= 0) {
        struct pollfd events[] = {
            { .fd = child_fd, .events = POLLIN },
            { .fd = timer, .events = POLLIN },
            { .fd = signals, .events = POLLIN },
        };
        int ready;
        do {
            ready = poll(events, sizeof(events) / sizeof(events[0]), -1);
        } while (ready < 0 && errno == EINTR);
        if (ready > 0) {
            kill(-child, SIGKILL);
            if ((events[2].revents & POLLIN) != 0) {
                struct signalfd_siginfo info;
                if (read(signals, &info, sizeof(info)) == (ssize_t)sizeof(info)) {
                    waitpid(child, NULL, WNOHANG);
                    return 128 + (int)info.ssi_signo;
                }
            }
            waitpid(child, NULL, WNOHANG);
            if ((events[0].revents & POLLIN) == 0 && (events[1].revents & POLLIN) != 0)
                timeout_notice();
            return 0;
        }
    }

    kill(-child, SIGKILL);
    return 0;
}
