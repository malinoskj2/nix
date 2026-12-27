import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { pathToFileURL } from 'node:url'

const { SCAN, MODE, FIXTURE } = process.env
const [, , path, original] = process.argv
const moved = path !== original
const target = MODE === 'active' || (moved && MODE === 'rollback')
const uid = process.getuid()
fs.appendFileSync(FIXTURE + '/events', moved ? 'rescan\n' : 'scan\n')
const probes = {
  readdirSync: name => name === '/proc' ? ['999999998'] : MODE === 'descriptor' ? ['7'] : [],
  statSync: () => ({ ino: 3n }),
  readlinkSync: name => {
    if (name.endsWith('/exe')) return '/fixture/worker'
    if (name.endsWith('/fd/7')) return path + '/tracked'
    return target ? path : FIXTURE + '/elsewhere'
  },
  readFileSync: name => {
    if (name.endsWith('/status')) return 'Name:\tworker\nUid:\t' + [uid, uid, uid, uid].join(' ') + '\n'
    if (name.endsWith('/maps') && MODE === 'mapping') return 'a-b r-xp 0 00:00 1 ' + path + '/tracked\n'
    return ''
  },
}
for (const [method, probe] of Object.entries(probes)) {
  const original = fs[method]
  fs[method] = (name, ...args) => typeof name === 'string' && /^\/proc(\/|$)/.test(name) ?
    probe(name) : original(name, ...args)
}
syncBuiltinESMExports()
await import(pathToFileURL(SCAN))
