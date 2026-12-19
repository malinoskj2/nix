#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Built static, so the loader never runs here and the Steam overlay that Steam
   puts in LD_PRELOAD cannot fail to load into this wrapper. */
int main(int argc, char **argv) {
  /* Accept existing Steam launch options as well as a bare command. */
  if (argc >= 4 && !strcmp(argv[1], "--name") && !strcmp(argv[3], "--")) {
    argv += 3;
    argc -= 3;
  }
  if (argc < 2) {
    fprintf(stderr, "usage: sandbox-steam-game COMMAND [ARG...]\n");
    return 2;
  }
  if (unsetenv("LD_PRELOAD") != 0) {
    perror("sandbox-steam-game: unsetenv");
    return 127;
  }
  execvp(argv[1], argv + 1);
  fprintf(stderr, "sandbox-steam-game: %s: %s\n", argv[1], strerror(errno));
  return 127;
}
