import { writeSync } from "node:fs";
import { runCli } from "./cli.ts";
import { openNvidiaDevice } from "./nvidia.ts";

const expected: string | undefined = undefined;

process.exitCode = runCli(process.argv.slice(2), {
  defaultExpected: expected,
  openDevice: openNvidiaDevice,
  stdout: (line) => { writeSync(1, `${line}\n`); },
  stderr: (line) => { writeSync(2, `${line}\n`); },
});
