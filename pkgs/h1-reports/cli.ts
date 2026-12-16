import { main } from "./commands.ts";

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(`error: ${(e as Error).message}\n`);
  process.exit(1);
});
