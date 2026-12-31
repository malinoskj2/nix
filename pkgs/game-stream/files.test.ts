import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { FileError, FileShare, numbered, safeName } from "./files.ts";
import { parseCursorLine, StillSplitter } from "./helpers.ts";

describe("file names", () => {
  test("plain names pass", () => {
    for (const name of ["a.txt", "my file (1).png", "naïve ✓.md", "archive.tar.gz", "$(id)", "-rf", "a;b&c"]) assert.equal(safeName(name), name);
  });

  test("anything with a path, a hidden start or a control character is refused", () => {
    for (const name of ["", ".", "..", ".env", "../a", "a/b", "/a", "a\\b", "a\0b", "a\nb", "a\x1b[2J", "a\u202egnp.exe", "a\u200bb", " a", "a ", "a\u2028b", "\ud800", "é".repeat(101)]) {
      assert.equal(safeName(name), null, JSON.stringify(name));
    }
  });

  test("a taken name gets a number before its ending", () => {
    assert.equal(numbered("clip.png", 0), "clip.png");
    assert.equal(numbered("clip.png", 2), "clip (2).png");
    assert.equal(numbered("Makefile", 1), "Makefile (1)");
  });
});

describe("the files folder", () => {
  const base = mkdtempSync(join(tmpdir(), "game-stream-files-"));
  const dir = join(base, "shared");
  const share = new FileShare(dir, { file: 100, folder: 250, spare: 0 });
  let port: number;
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url!.slice(1));
    (req.method === "PUT" ? share.receive(req, name).then((saved) => res.end(JSON.stringify(saved))) : share.send(res, name)).catch((err) => {
      if (!res.headersSent) res.writeHead(err instanceof FileError ? err.status : 500);
      res.end();
    });
  });
  const put = async (name: string, body: string) => (await fetch(`http://127.0.0.1:${port}/${encodeURIComponent(name)}`, { method: "PUT", body })).status;

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, ".upload-0123456789abcdef"), "left by a crash");
  });
  after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(base, { recursive: true, force: true });
  });

  test("a name in use is kept and the new file numbered; leftovers of a crash go", async () => {
    assert.equal(await put("a.txt", "one"), 200);
    assert.equal(await put("a.txt", "two"), 200);
    assert.deepEqual(readdirSync(dir).sort(), ["a (1).txt", "a.txt"]);
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "one");
    assert.equal(statSync(join(dir, "a.txt")).mode & 0o777, 0o600);
  });

  test("the caps hold for one file and for the folder", async () => {
    assert.equal(await put("big", "x".repeat(101)), 413);
    assert.equal(await put("full", "x".repeat(100)), 200);
    assert.equal(await put("more", "x".repeat(100)), 200);
    assert.equal(await put("over", "x".repeat(100)), 413);
    assert.ok(!existsSync(join(dir, "over")));
  });

  test("an upload cut short leaves nothing", async () => {
    const before = readdirSync(dir).length;
    const socket = net.connect(port, "127.0.0.1");
    socket.write("PUT /cut HTTP/1.1\r\nHost: x\r\nContent-Length: 40\r\n\r\nhalf");
    await sleep(100);
    socket.destroy();
    await sleep(200);
    assert.equal(readdirSync(dir).length, before);
  });

  test("a link in the folder is neither listed nor sent, even when it replaces a listed file", async () => {
    writeFileSync(join(base, "outside"), "outside the folder");
    symlinkSync(join(base, "outside"), join(dir, "link"));
    assert.ok(!(await share.list()).some((f) => f.name === "link"));
    await assert.rejects(share.ticket("link"), FileError);
    await assert.rejects(share.ticket("../outside"), FileError);
    const id = await share.ticket("a.txt");
    rmSync(join(dir, "a.txt"));
    symlinkSync(join(base, "outside"), join(dir, "a.txt"));
    assert.equal((await fetch(`http://127.0.0.1:${port}/${id}`)).status, 404);
  });

  test("a folder replaced by a link is refused", async () => {
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(base, "linked"));
    await assert.rejects(new FileShare(join(base, "linked")).list(), FileError);
  });
});

describe("helper output", () => {
  test("cursor lines", () => {
    assert.deepEqual(parseCursorLine("at 12 34 56"), { type: "cursor/at", x: 12, y: 34, seq: 56 });
    assert.deepEqual(parseCursorLine("hidden"), { type: "cursor/hidden" });
    assert.deepEqual(parseCursorLine("image 24 24 3 4 QUJD"), { type: "cursor/image", width: 24, height: 24, hotX: 3, hotY: 4, png: "QUJD" });
    for (const line of ["", "at 1 2", "image 9999 1 0 0 QUJD", 'image 1 1 0 0 "><script>', "other"]) assert.equal(parseCursorLine(line), null, line);
  });

  test("still records come out whole however the bytes arrive, and anything else is refused", () => {
    const record = (kind: string, body: Buffer) => {
      const head = Buffer.alloc(5);
      head.write(kind);
      head.writeUInt32BE(body.length, 1);
      return Buffer.concat([head, body]);
    };
    const all = Buffer.concat([record("S", Buffer.from([1, 2, 3, 4])), record("D", Buffer.alloc(8, 7)), record("P", Buffer.from("rectrectpng"))]);
    for (const step of [1, 7, all.length]) {
      const seen: string[] = [];
      const splitter = new StillSplitter((kind, data) => seen.push(`${kind}${data.length}`));
      for (let at = 0; at < all.length; at += step) splitter.push(all.subarray(at, at + step));
      assert.deepEqual(seen, ["S5", "D9", "P12"]);
    }
    assert.throws(() => new StillSplitter(() => {}).push(record("X", Buffer.alloc(1))));
  });
});
