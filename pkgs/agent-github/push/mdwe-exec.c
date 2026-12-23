#include <errno.h>
#include <stdio.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <unistd.h>

static int denies_exec_gain(void) {
    const int flags = MAP_PRIVATE | MAP_ANONYMOUS;
    const int length = sysconf(_SC_PAGESIZE);
    void *page = mmap(NULL, length, PROT_READ | PROT_WRITE | PROT_EXEC, flags, -1, 0);
    if (page != MAP_FAILED || errno != EACCES) return 0;

    page = mmap(NULL, length, PROT_READ | PROT_WRITE, flags, -1, 0);
    if (page == MAP_FAILED) return 0;
    int refused = mprotect(page, length, PROT_READ | PROT_EXEC) == -1 && errno == EACCES;
    munmap(page, length);
    return refused;
}

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    if (prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) < 0 ||
        prctl(PR_SET_MDWE, PR_MDWE_REFUSE_EXEC_GAIN, 0L, 0L, 0L) < 0) {
        perror("enable executable-memory protection");
        return 1;
    }
    if (!denies_exec_gain()) {
        fputs("executable-memory protection probe failed\n", stderr);
        return 1;
    }

    execvp(argv[1], argv + 1);
    perror("exec restricted fixture");
    return 1;
}
