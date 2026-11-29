import { runCli } from "../cli.ts";
import { openNvidiaDevice } from "../nvidia.ts";
import { fakeTime } from "./system.ts";

const [library, ...argv] = process.argv.slice(2);
if (library === undefined || library === "") throw new Error("missing fake driver path");
process.exitCode = runCli(argv, {
  defaultExpected: undefined,
  openDevice: () => openNvidiaDevice({ nvml: library, nvapi: library }),
  stdout: (line) => { process.stdout.write(`${line}\n`); },
  stderr: (line) => { process.stderr.write(`${line}\n`); },
  timing: fakeTime(),
});
