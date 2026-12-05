"use strict";

// Usage: node browsers.js <video file>. Prints one JSON line per check and exits nonzero on failure.
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const playwright = require("playwright");
const { chromium } = require("sandbox-playwright");

const video = process.argv[2];
let failed = false;

function report(name, ok, detail) {
  failed ||= !ok;
  console.log(JSON.stringify({ check: name, ok, detail }));
}

async function webgl() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<canvas id=c></canvas>");
    const renderer = await page.evaluate(() => {
      const gl = document.getElementById("c").getContext("webgl2") ?? document.getElementById("c").getContext("webgl");
      if (!gl) return null;
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    });
    const gpu = typeof renderer === "string" && /Vulkan/i.test(renderer) && !/SwiftShader|llvmpipe/i.test(renderer);
    report("chromium-webgl-gpu", gpu, renderer);
  } finally {
    await browser.close();
  }
}

async function webkitVideo() {
  const clip = readFileSync(video);
  const server = createServer((request, response) => {
    if (request.url !== "/clip.mp4") {
      response.setHeader("Content-Type", "text/html");
      response.end("<!doctype html><title>WebKit video smoke test</title>");
      return;
    }

    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), clip.length - 1) : clip.length - 1;
    if (start > end) {
      response.writeHead(416, { "Content-Range": `bytes */${clip.length}` }).end();
      return;
    }
    response.setHeader("Content-Type", "video/mp4");
    response.setHeader("Accept-Ranges", "bytes");
    response.setHeader("Content-Length", end - start + 1);
    if (range) {
      response.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${clip.length}` });
    }
    response.end(clip.subarray(start, end + 1));
  });
  const browser = await playwright.webkit.launch({ headless: true });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const result = await page.evaluate(async () => {
      const element = document.createElement("video");
      element.muted = true;
      element.preload = "auto";
      element.src = "/clip.mp4";
      document.body.append(element);
      const outcome = await new Promise((resolve) => {
        element.onerror = () => resolve({ error: element.error && element.error.message });
        element.onended = () => resolve({ ok: true });
        element.play().catch((error) => resolve({ error: String(error) }));
        setTimeout(() => resolve({ error: "timed out" }), 15000);
      });
      return { ...outcome, width: element.videoWidth, height: element.videoHeight, time: element.currentTime };
    });
    report("webkit-video-decode", Boolean(result.ok) && result.width === 1920 && result.height === 1080, result);
  } finally {
    server.close();
    await browser.close();
  }
}

(async () => {
  for (const check of [webgl, webkitVideo]) {
    try {
      await check();
    } catch (error) {
      report(check.name, false, String(error).split("\n")[0]);
    }
  }
  process.exit(failed ? 1 : 0);
})();
