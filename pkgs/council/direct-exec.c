#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

static int execute(char **argv) {
    const char *name = argv[0];
    if (strchr(name, '/')) {
        execve(name, argv, environ);
        return errno;
    }

    const char *path = getenv("PATH");
    if (!path) {
        path = "/bin:/usr/bin";
    }
    int failure = 0;
    for (;;) {
        const char *end = strchr(path, ':');
        size_t length = end ? (size_t)(end - path) : strlen(path);
        char *candidate = malloc(length + strlen(name) + 2);
        if (!candidate) {
            return ENOMEM;
        }
        memcpy(candidate, path, length);
        if (length) {
            candidate[length++] = '/';
        }
        strcpy(candidate + length, name);
        execve(candidate, argv, environ);
        int error = errno;
        free(candidate);
        if (!failure && error != ENOTDIR && error != ENOENT) {
            failure = error;
        }
        if (!end) {
            return failure ? failure : error;
        }
        path = end + 1;
    }
}

int main(int argc, char **argv) {
    if (argc < 2 || fcntl(3, F_SETFD, FD_CLOEXEC) < 0) {
        return 125;
    }

    /* A successful exec closes the error pipe, even if the backend forks. */
    int error = execute(argv + 1);
    if (dprintf(3, "%d", error) < 0) {
        return 125;
    }
    return 126;
}
