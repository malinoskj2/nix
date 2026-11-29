import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { env } from "node:process";
import { waitForFile } from "./install-barrier.ts";

const { COUNCIL_INSTALL_BARRIER: barrier } = env;
if (barrier === undefined) throw new Error("Missing installer test barrier");
const open = fs.open;
fs.open = async (...args) => {
  const handle = await open(...args);
  const path = args[0];
  if (typeof path !== "string" || !basename(path).startsWith(".council-member-7c41e9.")) return handle;
  try {
    await fs.writeFile(join(barrier, "paused"), path);
    await waitForFile(join(barrier, "release"));
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
};
syncBuiltinESMExports();
