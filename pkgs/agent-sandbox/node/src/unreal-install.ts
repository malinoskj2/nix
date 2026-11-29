import { mkdir, readdir, rename, stat, symlink } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { errorCode } from "./json-object.js";
import { physicalPath } from "./physical-path.js";
import { open } from "yauzl";
import type { ZipFile } from "yauzl";

async function validateZip(path: string): Promise<void> {
  const archive = await new Promise<ZipFile>((resolveArchive, reject) => {
    open(path, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error)
        reject(new Error("Provide the Linux installed-build ZIP downloaded from Epic.", { cause: error }));
      else resolveArchive(zip);
    });
  });
  try {
    await new Promise<void>((done, reject) => {
      archive.on("error", reject);
      archive.on("end", done);
      archive.on("entry", () => archive.readEntry());
      archive.readEntry();
    });
  } finally {
    archive.close();
  }
}

interface Installation {
  archive: string;
  directory: string;
  editorPath: string;
  run: (program: string, args: string[]) => void;
  check: (path: string) => string;
}

async function statIfPresent(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export async function install({ archive, directory, editorPath, run, check }: Installation): Promise<void> {
  const source = physicalPath(archive);
  if (!(await statIfPresent(source))?.isFile()) {
    throw new Error("Provide the Linux installed-build ZIP downloaded from Epic.");
  }
  const target = join(directory, basename(source, extname(source)));
  if ((await statIfPresent(target)) !== undefined)
    throw new Error(`Installation directory already exists: ${target}`);
  await validateZip(source);
  await mkdir(directory, { recursive: true });
  await mkdir(target);
  // unzip preserves the toolchain's executable modes and symlinks.
  run("unzip", ["-q", source, "-d", target]);
  const roots = [
    target,
    ...(await readdir(target, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(target, entry.name)),
  ];
  let root: string | undefined;
  for (const candidate of roots) {
    if ((await statIfPresent(join(candidate, editorPath)))?.isFile()) {
      root = candidate;
      break;
    }
  }
  if (root === undefined)
    throw new Error(`ZIP has no Linux UnrealEditor; extracted files remain at ${target}`);
  const checked = check(root);
  const link = join(directory, "current");
  const temporary = join(directory, `.current-${process.pid}`);
  await symlink(checked, temporary);
  await rename(temporary, link);
  process.stdout.write(`Installed ${root}; default build: ${link}\n`);
}
