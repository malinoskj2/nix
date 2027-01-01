import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
writeFileSync(process.env["FAKE_RECORD"] ?? "/dev/null", JSON.stringify({ cloud: process.env["FIRECRAWL_CLOUD"], key: process.env["FIRECRAWL_API_KEY"] ?? null, home: process.env["FIRECRAWL_LOCAL_HOME"], helper: helper.pid }));

createServer((request, response) => {
  if (request.headers.authorization !== `Bearer ${process.env["FIRECRAWL_LOCAL_TOKEN"] ?? ""}`) {
    response.statusCode = 401;
    response.end("{}");
    return;
  }
  if (request.url === "/health") {
    response.end("OK");
    return;
  }
  request.resume();
  response.end(JSON.stringify({ success: true, data: { rawHtml: "<p>rendered</p>" } }));
}).listen(port, "127.0.0.1");
