import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, readdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { getStaticTOMLValue, parseTOML } from "toml-eslint-parser";
import { refreshCodexConfig } from "../dist/unreal-codex-config.js";
import { launch, nodeProgram, readAll, shell, temporary } from "./fixtures.mjs";

const implementation = nodeProgram("unreal-sandbox");
const configUrl = "http://127.0.0.1:8000/mcp";
const settings = { enabled: false, url: configUrl, startup_timeout_sec: 30, tool_timeout_sec: 120 };

async function write(path, contents, options) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, options);
}

test("refresh changes only Unreal TOML fields, retains trivia and modes, and is idempotent", async (t) => {
  const home = await temporary(t);
  const config = join(home, ".codex/config.toml");
  const unrelated =
    '# Header\r\nmodel  =  "custom" # retain\r\n[projects."/project"]\r\ntrust_level = "trusted"\r\n[mcp_servers.other]\r\ncommand = "other"\r\n';
  await write(
    config,
    unrelated +
      '[mcp_servers."unreal-mcp"] # engine\r\nenabled   = true  # managed\r\ncommand = "obsolete" # retain line comment\r\n',
  );
  await chmod(config, 0o640);
  const gemini = join(home, ".gemini/config/mcp_config.json");
  await write(gemini, '{"theme":"fixture","mcpServers":{"other":{"command":"keep"}}}', { mode: 0o600 });
  const invoke = () =>
    launch(implementation, ["sync-harnesses"], { env: { ...process.env, HOME: home } }).done;
  const first = await invoke();
  assert.equal(first.code, 0, first.stderr);
  const content = await readFile(config, "utf8");
  assert.ok(content.startsWith(unrelated));
  assert.ok(
    content.includes(
      '[mcp_servers."unreal-mcp"] # engine\r\nenabled   = false  # managed\r\n # retain line comment\r\n',
    ),
  );
  assert.deepEqual(getStaticTOMLValue(parseTOML(content)).mcp_servers["unreal-mcp"], settings);
  assert.deepEqual(JSON.parse(await readFile(gemini)), {
    theme: "fixture",
    mcpServers: {
      other: { command: "keep" },
      "unreal-mcp": { disabled: true, serverUrl: configUrl, timeoutSeconds: 120 },
    },
  });
  const profile = getStaticTOMLValue(parseTOML(await readFile(join(home, ".codex/unreal.config.toml"), "utf8")));
  assert.deepEqual(profile, { mcp_servers: { "unreal-mcp": { enabled: true } } });
  const before = await stat(config);
  assert.equal(before.mode & 0o777, 0o640);
  assert.equal((await stat(gemini)).mode & 0o777, 0o600);
  const next = await invoke();
  assert.equal(next.code, 0, next.stderr);
  assert.equal(await readFile(config, "utf8"), content);
  assert.equal((await stat(config)).ino, before.ino);
});

test("fresh, inline, dotted and nested TOML configurations preserve other servers", () => {
  for (const source of [
    "",
    '[mcp_servers]\nother.command = "keep"\nunreal-mcp.command = "old"',
    'mcp_servers = { other = { command="keep" }, unreal-mcp = { command="old" } } # keep\n',
    'mcp_servers = { unreal-mcp.command="old", other = { command="keep" }, unreal-mcp.enabled=true }\n',
    'mcp_servers.unreal-mcp.enabled = true\n[mcp_servers.other]\ncommand = "keep"\n',
    '[mcp_servers.unreal-mcp.env] # old\nPATH = "old"\n[mcp_servers.other]\ncommand = "keep"\n',
    '[[mcp_servers.unreal-mcp]] # stale array\ncommand = "old"\n[mcp_servers.other]\ncommand = "keep"\n',
    'example = """\n[mcp_servers.unreal-mcp]\nenabled = true\n"""\n[mcp_servers.other]\ncommand = "keep"\n',
  ]) {
    const output = refreshCodexConfig(source, configUrl);
    const parsed = getStaticTOMLValue(parseTOML(output));
    assert.deepEqual(parsed.mcp_servers["unreal-mcp"], settings);
    if (source) assert.deepEqual(parsed.mcp_servers.other, { command: "keep" });
    assert.equal(refreshCodexConfig(output, configUrl), output);
  }
});

test("inline TOML retains surviving spacing, quoted keys, and equivalent value spelling", () => {
  const source =
    'mcp_servers = { "unreal-mcp" = { old = true, enabled   = true, startup_timeout_sec=0x1e, stale=1 }, other = { command="keep" } } # keep\n';
  const output = refreshCodexConfig(source, configUrl);
  assert.equal(
    output,
    'mcp_servers = { "unreal-mcp" = { enabled   = false, startup_timeout_sec=0x1e, url = "http://127.0.0.1:8000/mcp", tool_timeout_sec = 120 }, other = { command="keep" } } # keep\n',
  );
  assert.equal(refreshCodexConfig(output, configUrl), output);
});

test("prepare keeps unrelated JSON and INI details, enables both plugins, and is idempotent", async (t) => {
  const home = await temporary(t);
  const project = join(home, "My Game.uproject");
  const ini = join(home, "Saved/Config/LinuxEditor/EditorPerProjectUserSettings.ini");
  const env = { ...process.env, HOME: home };
  await write(
    project,
    JSON.stringify({
      Modules: [{ Name: "Game" }],
      Plugins: [
        { Name: "Other", Enabled: true },
        { Name: "ModelContextProtocol", Enabled: false },
      ],
    }),
  );
  await write(
    ini,
    "[Other]\nOption=Keep\n[/Script/ModelContextProtocolEngine.ModelContextProtocolSettings]\nbAutoStartServer=False\nUnrelated=Keep\n[After]\nOption=Keep\n",
  );
  const result = await launch(implementation, ["prepare", project], { env }).done;
  assert.equal(result.code, 0, result.stderr);
  const firstProject = await readFile(project, "utf8");
  const firstIni = await readFile(ini, "utf8");
  assert.deepEqual(JSON.parse(firstProject), {
    Modules: [{ Name: "Game" }],
    Plugins: [
      { Name: "Other", Enabled: true },
      { Name: "ModelContextProtocol", Enabled: true },
      { Name: "AllToolsets", Enabled: true },
    ],
  });
  assert.match(
    firstIni,
    /Unrelated=Keep\nbAutoStartServer=True\nServerPortNumber=8000\nServerUrlPath=\/mcp\n\[After\]\nOption=Keep/,
  );
  assert.equal((await launch(implementation, ["prepare", project], { env }).done).code, 0);
  assert.equal(await readFile(project, "utf8"), firstProject);
  assert.equal(await readFile(ini, "utf8"), firstIni);
});

test("engine checks and editor/automation commands use fixture binaries and track editor ownership", async (t) => {
  const root = await temporary(t);
  const engine = join(root, "engine");
  const env = {
    ...process.env,
    HOME: root,
    UE_ROOT: engine,
    XDG_RUNTIME_DIR: root,
    DISPLAY: ":123",
    PATH: join(root, "bin") + ":" + process.env.PATH,
    UNREAL_RUNTIME_LIBRARY_PATH: "/fixture/libs",
    LD_LIBRARY_PATH: "/fixture/original",
  };
  await write(
    join(engine, "Engine/Binaries/Linux/UnrealEditor"),
    shell + 'printf "%s\\n" "$SDL_VIDEODRIVER" "$DISPLAY" "$TMPDIR" "$@"\nexec sleep 2\n',
    { mode: 0o755 },
  );
  await write(join(engine, "Engine/Build/BatchFiles/RunUAT.sh"), 'printf "%s\\n" "$LD_LIBRARY_PATH" "$@"\n');
  await write(join(root, "bin/sandbox-display"), shell + "exit 0\n", { mode: 0o755 });
  const version = join(engine, "Engine/Build/Build.version");
  const invoke = (...args) => launch(implementation, args, { env });
  await write(version, '{"MajorVersion":5,"MinorVersion":7}');
  assert.match((await invoke("uat").done).stderr, /5.8 or newer/);
  await write(version, '{"MajorVersion":5,"MinorVersion":8}');
  await write(join(engine, "Engine/Plugins/Experimental/MCP/ModelContextProtocol.uplugin"), "{}");
  assert.match((await invoke("uat").done).stderr, /missing the AllToolsets plugin/);
  await write(join(engine, "Engine/Plugins/Tools/AllToolsets.uplugin"), "{}");
  const automation = await invoke("uat", "BuildCookRun", "-fixture").done;
  assert.equal(automation.code, 0, automation.stderr);
  assert.equal(automation.stdout, "/fixture/libs:/fixture/original\nBuildCookRun\n-fixture\n");

  const project = join(root, "Fixture.uproject");
  assert.equal((await invoke("init", project).done).code, 0);
  const active = invoke("editor", project, "-fixture");
  t.after(async () => {
    active.child.kill();
    await active.done;
  });
  let output = "";
  while (!output.includes("-fixture\n")) output += (await once(active.child.stdout, "data"))[0];
  assert.match(output, /Editor MCP: http:\/\/127\.0\.0\.1:8000\/mcp\nx11\n:123\n/);
  assert.match(output, /-ModelContextProtocolPort=8000\n-unattended\n-nosplash\n-fixture\n/);
  const duplicate = await invoke("editor", project).done;
  assert.equal(duplicate.code, 1, duplicate.stderr);
  assert.match(duplicate.stderr, /An Unreal editor is already running/);
  assert.equal((await stat(join(root, "unreal-editor.lock"))).mode & 0o777, 0o600);
});

test("install validates a generated ZIP and preserves executable toolchain and current link", async (t) => {
  const root = await temporary(t);
  const fixture = join(root, "fixture");
  const engine = join(fixture, "Engine");
  await write(join(engine, "Binaries/Linux/UnrealEditor"), shell + "exit 0\n", { mode: 0o755 });
  await symlink("UnrealEditor", join(engine, "Binaries/Linux/EditorLink"));
  await write(join(engine, "Build/Build.version"), '{"MajorVersion":5,"MinorVersion":8}');
  await write(join(engine, "Plugins/ModelContextProtocol.uplugin"), "{}");
  await write(join(engine, "Plugins/AllToolsets.uplugin"), "{}");
  const archive = join(root, "Linux.zip");
  assert.equal((await launch(["zip"], ["-qry", archive, "Engine"], { cwd: fixture }).done).code, 0);
  const env = { ...process.env, HOME: root };
  const installed = await launch(implementation, ["install", archive], { env }).done;
  assert.equal(installed.code, 0, installed.stderr);
  const directory = join(root, ".local/share/unreal-engine");
  assert.equal(await readlink(join(directory, "current")), join(directory, "Linux"));
  assert.equal(await readlink(join(directory, "current/Engine/Binaries/Linux/EditorLink")), "UnrealEditor");
  assert.equal(
    (await stat(join(directory, "current/Engine/Binaries/Linux/UnrealEditor"))).mode & 0o111,
    0o111,
  );
  const repeat = await launch(implementation, ["install", archive], { env }).done;
  assert.equal(repeat.code, 1);
  assert.match(repeat.stderr, /Installation directory already exists/);
});

async function fabEngine(root) {
  const engine = join(root, "engines/5.9.0");
  await write(join(engine, "Engine/Binaries/Linux/UnrealEditor"), shell + "exit 0\n", { mode: 0o755 });
  await write(join(engine, "Engine/Binaries/Linux/UnrealEditor.modules"), '{"BuildId":"61469031","Modules":{}}');
  await write(join(engine, "Engine/Build/Build.version"), '{"MajorVersion":5,"MinorVersion":9,"PatchVersion":0}');
  await write(join(engine, "Engine/Plugins/ModelContextProtocol.uplugin"), "{}");
  await write(join(engine, "Engine/Plugins/AllToolsets.uplugin"), "{}");
  return engine;
}

async function fabArchive(root, name, { engineVersion = "5.9.0", buildId = "61469031", version = "0.0.23", extra } = {}) {
  const fixture = join(root, `fixture-${name}`);
  const plugin = join(fixture, "Engine/Plugins/Fab");
  const descriptor = {
    VersionName: version,
    EngineVersion: engineVersion,
    EnabledByDefault: true,
    Modules: [
      { Name: "Fab", Type: "Editor", PlatformAllowList: ["Linux", "Win64", "Mac"] },
      { Name: "FabToolset", Type: "Editor", PlatformAllowList: ["Linux", "Win64", "Mac"] },
    ],
  };
  await write(join(plugin, "Fab.uplugin"), JSON.stringify(descriptor));
  await write(
    join(plugin, "Binaries/Linux/UnrealEditor.modules"),
    JSON.stringify({ BuildId: buildId, Modules: { Fab: "libUnrealEditor-Fab.so", FabToolset: "libUnrealEditor-FabToolset.so" } }),
  );
  await write(join(plugin, "Binaries/Linux/libUnrealEditor-Fab.so"), "fab", { mode: 0o755 });
  await write(join(plugin, "Binaries/Linux/libUnrealEditor-FabToolset.so"), "toolset", { mode: 0o755 });
  if (extra) await write(join(fixture, extra), "extra");
  const archive = join(root, name);
  assert.equal((await launch(["zip"], ["-qry", archive, "Engine"], { cwd: fixture }).done).code, 0);
  return archive;
}

test("install-fab installs a matching Linux Fab ZIP into the shared engine and upgrades only with --replace", async (t) => {
  const root = await temporary(t);
  const engine = await fabEngine(root);
  const env = { ...process.env, HOME: root, UE_ROOT: engine };
  const archive = await fabArchive(root, "Linux_Fab_5.9.0_0.0.23.zip");
  const original = await readFile(archive);
  const installed = await launch(implementation, ["install-fab", archive], { env }).done;
  assert.equal(installed.code, 0, installed.stderr);
  assert.match(installed.stdout, /Installed Fab 0\.0\.23/);
  const plugin = join(engine, "Engine/Plugins/Fab");
  assert.equal((await stat(join(plugin, "Binaries/Linux/libUnrealEditor-Fab.so"))).mode & 0o111, 0o111);
  assert.deepEqual(await readFile(archive), original);
  assert.deepEqual((await readdir(join(root, "engines"))).sort(), ["5.9.0"]);

  const repeat = await launch(implementation, ["install-fab", archive], { env }).done;
  assert.equal(repeat.code, 1);
  assert.match(repeat.stderr, /already installed .*--replace/);

  const upgrade = await fabArchive(root, "Linux_Fab_5.9.0_0.0.24.zip", { version: "0.0.24" });
  const replaced = await launch(implementation, ["install-fab", "--replace", upgrade], { env }).done;
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.equal(JSON.parse(await readFile(join(plugin, "Fab.uplugin"), "utf8")).VersionName, "0.0.24");
  const [previous] = await readdir(join(root, "engines/fab-previous"));
  assert.match(previous, /^5\.9\.0-Fab-0\.0\.23-\d+$/);
  assert.deepEqual((await readdir(join(root, "engines"))).sort(), ["5.9.0", "fab-previous"]);
});

test("install-fab refuses missing, mismatched and foreign archives and leaves the engine untouched", async (t) => {
  const root = await temporary(t);
  const engine = await fabEngine(root);
  const env = { ...process.env, HOME: root, UE_ROOT: engine };
  const notZip = join(root, "Linux_Fab_5.9.0_0.0.23-broken.zip");
  await writeFile(notZip, "not a zip");
  const cases = [
    [join(root, "missing.zip"), /Provide the Linux Fab ZIP/],
    [notZip, /Provide the Linux Fab ZIP/],
    [await fabArchive(root, "Linux_Fab_5.8.0_0.0.23.zip", { engineVersion: "5.8.0" }), /is for Unreal 5\.8\.0/],
    [await fabArchive(root, "fab-old.zip", { engineVersion: "5.8.0" }), /for Unreal 5\.8\.0, but the engine is 5\.9/],
    [await fabArchive(root, "fab-build.zip", { buildId: "1" }), /built for engine build 1/],
    [await fabArchive(root, "fab-extra.zip", { extra: "Engine/Binaries/Linux/evil" }), /outside Engine\/Plugins\/Fab/],
  ];
  for (const [archive, message] of cases) {
    const result = await launch(implementation, ["install-fab", archive], { env }).done;
    assert.equal(result.code, 1, archive);
    assert.match(result.stderr, message);
  }
  assert.deepEqual(await readdir(join(engine, "Engine/Plugins")), ["AllToolsets.uplugin", "ModelContextProtocol.uplugin"].sort());
  assert.deepEqual(await readdir(join(root, "engines")), ["5.9.0"]);
  const usage = await launch(implementation, ["install-fab"], { env }).done;
  assert.equal(usage.code, 2);
});

test("official MCP client exercises the local handshake, list and read-only tool call", async (t) => {
  const calls = [];
  const service = createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    void readAll(request).then(
      (body) => {
        const frame = JSON.parse(body);
        calls.push(frame);
        const results = {
          initialize: {
            protocolVersion: frame.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1.0.0" },
          },
          "tools/list": { tools: [{ name: "list_toolsets", inputSchema: { type: "object" } }] },
          "tools/call": { content: [{ type: "text", text: "Fixture toolsets" }], isError: false },
        };
        if (frame.id === undefined) response.writeHead(202).end();
        else
          response
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: results[frame.method] }));
      },
      () => response.writeHead(500).end(),
    );
  });
  t.after(() => service.close());
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const url = `http://127.0.0.1:${service.address().port}/mcp`;
  const result = await launch(implementation, ["mcp-check"], {
    env: { ...process.env, UNREAL_MCP_URL: url, NODE_USE_ENV_PROXY: "0" },
  }).done;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Fixture toolsets/);
  assert.ok(result.stdout.includes(`Unreal MCP verified at ${url}`));
  assert.deepEqual(
    calls.map(({ method }) => method),
    ["initialize", "notifications/initialized", "tools/list", "tools/call"],
  );
  assert.deepEqual(calls.at(-1).params, { name: "list_toolsets", arguments: {} });
});
test("prepare edits the physical parent selected by a symlink path", async (t) => {
  const root = await temporary(t);
  await mkdir(join(root, "physical/child"), { recursive: true });
  await symlink("physical/child", join(root, "link"));
  await writeFile(join(root, "Game.uproject"), '{"Description":"lexical"}');
  await writeFile(join(root, "physical/Game.uproject"), '{"Description":"physical"}');
  const result = await launch(implementation, ["prepare", "link/../Game.uproject"], { cwd: root }).done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(join(root, "Game.uproject"), "utf8"), '{"Description":"lexical"}');
  const physical = JSON.parse(await readFile(join(root, "physical/Game.uproject"), "utf8"));
  assert.equal(physical.Description, "physical");
  assert.deepEqual(
    physical.Plugins.map(({ Name }) => Name),
    ["ModelContextProtocol", "AllToolsets"],
  );
});

test("TOML preserves embedded comments from removed and replaced multiline values", () => {
  const source = [
    "[mcp_servers.unreal-mcp]",
    "args = [ # opening",
    '  "obsolete", # item',
    "] # following",
    "enabled = [ # replaced",
    "  true, # other item",
    "] # still here",
    "startup_timeout_sec = 30",
    "[mcp_servers.other]",
    'command = "keep"',
  ].join("\r\n");
  const updated = refreshCodexConfig(source, configUrl);
  for (const comment of ["opening", "item", "following", "replaced", "other item", "still here"]) {
    assert.match(updated, new RegExp(`(?:^| )# ${comment}\\r\\n`, "m"));
  }
  assert.equal(updated.replaceAll("\r\n", "").includes("\n"), false);
  assert.equal(refreshCodexConfig(updated, configUrl), updated);
  assert.match(updated, /enabled = false # still here/);
  assert.doesNotMatch(updated, /obsolete/);
});
test("stateful MCP negotiates a fixed protocol, streams results and closes sessions through the packaged proxy environment", async (t) => {
  const version = "2025-03-26";
  const session = "fixture-session";
  const calls = [];
  let proxyRequests = 0;
  let toolState = "ok";
  const proxy = createServer((_request, response) => {
    proxyRequests++;
    response.writeHead(503).end();
  });
  const service = createServer((request, response) => {
    if (request.method !== "POST") {
      if (request.method === "DELETE") {
        calls.push({ method: "DELETE", headers: request.headers });
        response.writeHead(204).end();
      } else response.writeHead(405).end();
      return;
    }
    void readAll(request).then(
      (body) => {
        const rpc = JSON.parse(body);
        calls.push({ ...rpc, headers: request.headers });
        if (rpc.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const results = {
          initialize: {
            protocolVersion: version,
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1.0.0" },
          },
          "tools/list": {
            tools:
              toolState === "missing" ? [] : [{ name: "list_toolsets", inputSchema: { type: "object" } }],
          },
          "tools/call": {
            content: [{ type: "text", text: "Fixture toolsets" }],
            isError: toolState === "error",
          },
        };
        const result = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: results[rpc.method] });
        if (rpc.method === "initialize") {
          response
            .writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": session })
            .end(result);
        } else if (rpc.method === "tools/call") {
          response
            .writeHead(200, { "Content-Type": "text/event-stream" })
            .end(`event: message\ndata: ${result}\n\n`);
        } else {
          response.writeHead(200, { "Content-Type": "application/json" }).end(result);
        }
      },
      () => response.writeHead(500).end(),
    );
  });
  for (const listener of [service, proxy]) {
    t.after(() => listener.close());
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
  }
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const url = `http://127.0.0.1:${service.address().port}/mcp`;
  const env = {
    ...process.env,
    UNREAL_MCP_URL: url,
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
  };
  for (const state of ["ok", "error", "missing"]) {
    toolState = state;
    const offset = calls.length;
    const result = await launch(implementation, ["mcp-check"], { env }).done;
    const expected = [
      "initialize",
      "notifications/initialized",
      "tools/list",
      ...(state === "missing" ? [] : ["tools/call"]),
      "DELETE",
    ];
    const round = calls.slice(offset);
    assert.deepEqual(
      round.map(({ method }) => method),
      expected,
      result.stderr,
    );
    for (const request of round.slice(1)) {
      assert.equal(request.headers["mcp-session-id"], session);
      assert.equal(request.headers["mcp-protocol-version"], version);
    }
    assert.equal(proxyRequests, 0);
    assert.equal(result.code, state === "ok" ? 0 : 1, result.stderr);
    if (state === "ok") assert.match(result.stdout, /Fixture toolsets/);
    else if (state === "missing") assert.match(result.stderr, /No list_toolsets tool/);
    else assert.match(result.stderr, /Unreal read-only MCP call failed/);
  }
});
