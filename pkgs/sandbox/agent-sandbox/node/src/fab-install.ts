import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { errorCode, object } from "./json-object.js";
import { physicalPath } from "./physical-path.js";
import { open } from "yauzl";
import type { Entry, ZipFile } from "yauzl";

const pluginPath = "Engine/Plugins/Fab";
const descriptorPath = `${pluginPath}/Fab.uplugin`;
const binariesPath = `${pluginPath}/Binaries/Linux`;
const modulesPath = `${binariesPath}/UnrealEditor.modules`;
const engineModulesPath = "Engine/Binaries/Linux/UnrealEditor.modules";
const metadataLimit = 1 << 20;
const parentEntries = new Set(["Engine/", "Engine/Plugins/"]);
const archiveName = /^Linux_Fab_(\d+)\.(\d+)\.(\d+)_[\w.]+\.zip$/;

interface Engine {
  major: number;
  minor: number;
  buildId: string;
}

interface Plugin {
  versionName: string;
}

function parse(path: string, text: string): Record<string, unknown> {
  try {
    return object(JSON.parse(text));
  } catch (error) {
    throw new Error(`${path} is not a JSON object`, { cause: error });
  }
}

async function engineFacts(root: string): Promise<Engine> {
  const version = parse("Build.version", await readFile(join(root, "Engine/Build/Build.version"), "utf8"));
  let modules: Record<string, unknown>;
  try {
    modules = parse(engineModulesPath, await readFile(join(root, engineModulesPath), "utf8"));
  } catch (error) {
    throw new Error(`The engine at ${root} has no readable ${engineModulesPath}.`, { cause: error });
  }
  const buildId = modules["BuildId"];
  if (typeof buildId !== "string" || buildId === "")
    throw new Error(`The engine's ${engineModulesPath} has no BuildId.`);
  return { major: Number(version["MajorVersion"]), minor: Number(version["MinorVersion"]), buildId };
}

function linuxEditorModules(descriptor: Record<string, unknown>): string[] {
  const modules = descriptor["Modules"];
  if (!Array.isArray(modules)) throw new TypeError("Fab.uplugin has no Modules list.");
  return modules.map(object).flatMap((module) => {
    const allow = module["PlatformAllowList"];
    const linux = !Array.isArray(allow) || allow.includes("Linux");
    const name = module["Name"];
    if (typeof name !== "string") throw new TypeError("Fab.uplugin names a module without a Name.");
    return module["Type"] === "Editor" && linux ? [name] : [];
  });
}

// Unreal loads a binary plugin only when its BuildId matches the editor's; anything else would
// stop an unattended editor at a rebuild prompt it cannot answer.
function checkPlugin(
  engine: Engine,
  descriptorText: string,
  modulesText: string,
  has: (path: string) => boolean,
): Plugin {
  const descriptor = parse("Fab.uplugin", descriptorText);
  const engineVersion = descriptor["EngineVersion"];
  const match = typeof engineVersion === "string" ? /^(\d+)\.(\d+)/.exec(engineVersion) : null;
  if (match === null) throw new Error("Fab.uplugin has no EngineVersion.");
  if (Number(match[1]) !== engine.major || Number(match[2]) !== engine.minor)
    throw new Error(
      `This Fab build is for Unreal ${match.input}, but the engine is ${engine.major}.${engine.minor}; download the Linux Fab ZIP for this engine version.`,
    );
  const modules = parse("UnrealEditor.modules", modulesText);
  if (modules["BuildId"] !== engine.buildId)
    throw new Error(
      `Fab's Linux binaries were built for engine build ${String(modules["BuildId"])}, but the engine is build ${engine.buildId}.`,
    );
  const libraries = object(modules["Modules"] ?? {});
  for (const name of linuxEditorModules(descriptor)) {
    const library = libraries[name];
    if (typeof library !== "string" || !has(`${binariesPath}/${library}`))
      throw new Error(`Fab's Linux binaries lack the ${name} editor module.`);
  }
  return { versionName: versionName(descriptor) };
}

function versionName(descriptor: Record<string, unknown>): string {
  const name = descriptor["VersionName"];
  return typeof name === "string" ? name : "unknown";
}

function isSymlink(entry: Entry): boolean {
  return ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000;
}

async function readEntry(archive: ZipFile, entry: Entry): Promise<string> {
  if (entry.uncompressedSize > metadataLimit) throw new Error(`${entry.fileName} is too large`);
  const stream = await new Promise<Readable>((resolveStream, reject) => {
    archive.openReadStream(entry, (error, opened) => (error ? reject(error) : resolveStream(opened)));
  });
  return (await buffer(stream)).toString("utf8");
}

async function inspectArchive(path: string, engine: Engine): Promise<Plugin> {
  const archive = await new Promise<ZipFile>((resolveArchive, reject) => {
    open(path, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error) reject(new Error("Provide the Linux Fab ZIP downloaded from Fab.", { cause: error }));
      else resolveArchive(zip);
    });
  });
  const files = new Set<string>();
  const metadata = new Map<string, string>();
  try {
    await new Promise<void>((done, reject) => {
      archive.on("error", reject);
      archive.on("end", done);
      archive.on("entry", (entry: Entry) => {
        const name = entry.fileName;
        if (parentEntries.has(name)) {
          archive.readEntry();
          return;
        }
        if (!name.startsWith(`${pluginPath}/`)) {
          reject(new Error(`The ZIP holds ${name} outside ${pluginPath}; it is not a Linux Fab plugin ZIP.`));
          return;
        }
        if (isSymlink(entry)) {
          reject(new Error(`The ZIP holds a symbolic link, ${name}.`));
          return;
        }
        files.add(name);
        if (name !== descriptorPath && name !== modulesPath) {
          archive.readEntry();
          return;
        }
        readEntry(archive, entry).then((text) => {
          metadata.set(name, text);
          archive.readEntry();
        }, reject);
      });
      archive.readEntry();
    });
  } finally {
    archive.close();
  }
  const descriptor = metadata.get(descriptorPath);
  const modules = metadata.get(modulesPath);
  if (descriptor === undefined) throw new Error(`The ZIP has no ${descriptorPath}.`);
  if (modules === undefined) throw new Error(`The ZIP has no Linux editor binaries (${modulesPath}).`);
  return checkPlugin(engine, descriptor, modules, (file) => files.has(file));
}

async function statIfPresent(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export async function installedFab(root: string): Promise<string> {
  const plugin = join(root, pluginPath);
  const descriptor = await readIfPresent(join(plugin, "Fab.uplugin"));
  if (descriptor === undefined) return "not installed";
  const modules = (await readIfPresent(join(root, modulesPath))) ?? "{}";
  const engine = await engineFacts(root);
  const present = new Set<string>();
  for (const name of Object.values(object(parse("UnrealEditor.modules", modules)["Modules"] ?? {})))
    if (typeof name === "string" && (await statIfPresent(join(root, binariesPath, name)))?.isFile())
      present.add(`${binariesPath}/${name}`);
  const { versionName } = checkPlugin(engine, descriptor, modules, (file) => present.has(file));
  return `${versionName} at ${plugin}`;
}

interface Installation {
  archive: string;
  root: string;
  replace: boolean;
  run: (program: string, args: string[]) => void;
}

export async function installFab({ archive, root, replace, run }: Installation): Promise<void> {
  const source = physicalPath(archive);
  if (!(await statIfPresent(source))?.isFile()) throw new Error("Provide the Linux Fab ZIP downloaded from Fab.");
  const engine = await engineFacts(root);
  const named = archiveName.exec(basename(source));
  if (named !== null && (Number(named[1]) !== engine.major || Number(named[2]) !== engine.minor))
    throw new Error(
      `${basename(source)} is for Unreal ${named[1]}.${named[2]}.${named[3]}, but the engine is ${engine.major}.${engine.minor}.`,
    );
  const plugin = await inspectArchive(source, engine);
  const target = join(root, pluginPath);
  const existing = await readIfPresent(join(target, "Fab.uplugin"));
  if ((await statIfPresent(target)) !== undefined && !replace)
    throw new Error(`Fab is already installed at ${target}; pass --replace to upgrade it.`);

  const shared = dirname(root);
  const staging = await mkdtemp(join(shared, ".fab-install-"));
  try {
    // unzip preserves the shared libraries' modes; the archive itself is only read.
    run("unzip", ["-q", source, "-d", staging]);
    const staged = join(staging, pluginPath);
    if (!(await statIfPresent(join(staged, "Fab.uplugin")))?.isFile())
      throw new Error("Extraction produced no Fab.uplugin.");
    let previous: string | undefined;
    if ((await statIfPresent(target)) !== undefined) {
      const oldVersion = existing === undefined ? "unknown" : versionName(parse("Fab.uplugin", existing));
      previous = join(shared, "fab-previous", `${basename(root)}-Fab-${oldVersion}-${Date.now()}`);
      await mkdir(dirname(previous), { recursive: true });
      await rename(target, previous);
    }
    try {
      await rename(staged, target);
    } catch (error) {
      if (previous !== undefined) await rename(previous, target);
      throw error;
    }
    process.stdout.write(
      `Installed Fab ${plugin.versionName} at ${target}${previous === undefined ? "" : `; previous version moved to ${previous}`}\n`,
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
