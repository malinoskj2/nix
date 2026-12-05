#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Built static, so the loader never runs here and the Steam overlay that Steam
   puts in LD_PRELOAD can't fail to load into this wrapper. gpu-game and the
   game then start without it. */
int main(int argc, char **argv) {
  (void)argc;
  if (unsetenv("LD_PRELOAD") != 0) {
    perror("sandbox-steam-game: unsetenv");
    return 127;
  }
  argv[0] = "gpu-game";
  execvp(argv[0], argv);
  fprintf(stderr, "sandbox-steam-game: gpu-game: %s\n", strerror(errno));
  return 127;
}
