import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [, , below, baseConfig, ...args] = process.argv;
const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((line) => {
  const [mount, filesystem] = line.split(' - ');
  return [mount.split(' ')[4], filesystem?.split(' ')[0]];
});
const collectors = {
  enable_btrfs_stats: mounts.some(([, filesystem]) => filesystem === 'btrfs'),
  enable_ksm_stats: existsSync('/sys/kernel/mm/ksm/pages_shared'),
  enable_resctrl_stats: mounts.some(([mount, filesystem]) =>
    mount === '/sys/fs/resctrl' && filesystem === 'resctrl'),
};
const base = readFileSync(baseConfig, 'utf8');
const config = join(process.env.RUNTIME_DIRECTORY, 'below.conf');
writeFileSync(config, `${base}\n${Object.entries(collectors).map(
  ([key, enabled]) => `${key} = ${enabled}`,
).join('\n')}\n`);
console.log('Below collector availability', collectors);
process.execve(below, [below, '--config', config, ...args], process.env);
