import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Restrict inode-based receipts to ext, btrfs, XFS, tmpfs and the sandbox overlay.
const local = new Set([0xef53, 0x9123683e, 0x58465342, 0x01021994, 0x794c7630]);
const big = { bigint: true };

function checkLocal(directory) {
  if (!local.has(statfsSync(directory).type)) throw new Error("media reuse requires local storage");
}

function pathInWorktree(name) {
  if (typeof name !== "string" || name.includes("\0")) throw new Error("invalid media path");
  const parts = name.split("/");
  if (parts.some(part => !part || part === ".." || part === ".")) throw new Error("use worktree-relative media paths");
  let dir = process.cwd();
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory()) throw new Error("expected a local directory without symlinks");
    checkLocal(dir);
  }
  return resolve(name);
}

function identity(file) {
  if (!file.isFile()) throw new Error("expected a regular media file");
  return [file.dev, file.ino, file.birthtimeNs, file.ctimeNs, file.mtimeNs, file.size].join(":");
}

function stamp(path) {
  const file = lstatSync(path, big);
  if (!file.isFile()) throw new Error("expected a regular media file without symlinks");
  checkLocal(path);
  return identity(file);
}

function inspect(spec, program) {
  checkLocal(".");
  const cwd = lstatSync(".", big);
  const request = pathInWorktree(spec);
  const generator = pathInWorktree(program);
  const version = stamp(request);
  const fd = openSync(request, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let recipe;
  try {
    const file = fstatSync(fd, big);
    if (file.size > 65536n || identity(file) !== version) throw new Error("invalid media request");
    recipe = JSON.parse(readFileSync(fd, "utf8"));
    if (identity(fstatSync(fd, big)) !== version) throw new Error("media request changed");
  } finally {
    closeSync(fd);
  }
  const text = value => typeof value === "string" && value.trim().length > 0;
  if (!recipe || recipe.version !== 1 || !text(recipe.quality) || !text(recipe.toolVersion)
      || !((Number.isSafeInteger(recipe.seed) && recipe.seed >= 0) || (text(recipe.seed) && /^\d{1,40}$/.test(recipe.seed)))
      || !(recipe.modelRevision === null || (text(recipe.modelRevision) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(recipe.modelRevision)))
      || !recipe.parameters || typeof recipe.parameters !== "object" || Array.isArray(recipe.parameters)
      || !Array.isArray(recipe.sources) || !recipe.sources.length || recipe.sources.length > 64
      || !Array.isArray(recipe.tools) || recipe.tools.length > 64
      || typeof recipe.fresh !== "boolean") throw new Error("incomplete media request");
  const dependencies = [...recipe.sources, ...recipe.tools].map(name => stamp(pathInWorktree(name)));
  const inputs = [cwd.dev, cwd.ino, version, stamp(generator), ...dependencies].join("/");
  return { inputs, generator, request, output: pathInWorktree(recipe.output), fresh: recipe.fresh };
}

export function beginMedia(spec, program) {
  const before = inspect(spec, program);
  const fd = openSync(before.output, "wx", 0o600);
  return {
    fd, command: before.generator, request: before.request,
    complete(directory, success) {
      try {
        if (!success || before.fresh) return false;
        const after = inspect(spec, program);
        const file = fstatSync(fd, big);
        if (before.inputs !== after.inputs || file.size === 0n || identity(file) !== stamp(before.output)) return false;
        writeFileSync(join(directory, "media"), JSON.stringify([after.inputs, identity(file)]), { flag: "wx", mode: 0o600 });
        return true;
      } finally {
        closeSync(fd);
      }
    },
  };
}

export function retrieveMedia(directory, spec, program) {
  const current = inspect(spec, program);
  if (current.fresh) return;
  const proof = readFileSync(join(directory, "media"), "utf8");
  if (JSON.stringify([current.inputs, stamp(current.output)]) === proof) return current.output;
}
