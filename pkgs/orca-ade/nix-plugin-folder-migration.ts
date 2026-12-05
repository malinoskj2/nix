import { join } from 'node:path'
import { getUserPluginsDir } from '../discovery/plugin-discovery'
import { readPluginCurrentPointer } from '../installation/plugin-current-pointer'
import { readPluginLockfile } from '../installation/plugin-install-lockfile-store'
import { installStagedPluginTree } from '../installation/plugin-install-staging'
import { serializePluginMutation } from '../installation/plugin-mutation-queue'
import { bootstrapBundledPlugins } from './plugin-bundled-bootstrap'

const legacyNixPluginKeys = ['chron0.discord-presence', 'etherll.usage-insights']

export async function bootstrapNixPluginFolders(
  options: Parameters<typeof bootstrapBundledPlugins>[0],
  refreshPlugins: () => Promise<void>
): ReturnType<typeof bootstrapBundledPlugins> {
  const pluginsDir = getUserPluginsDir(options.userDataPath)
  const migrated = await serializePluginMutation(pluginsDir, async () => {
    const lock = await readPluginLockfile(pluginsDir)
    let changed = false
    for (const pluginKey of legacyNixPluginKeys) {
      const installed = lock.plugins[pluginKey]
      if (installed?.source.kind !== 'bundled') {
        continue
      }

      const pluginDir = join(pluginsDir, pluginKey)
      if ((await readPluginCurrentPointer(pluginDir)) !== installed.contentHash) {
        throw new Error(`Cannot migrate ${pluginKey}: its active version does not match its lock entry`)
      }
      // Adopt the exact installed bytes so existing consent still matches, including for disabled plugins.
      // The declarative installer can later update enabled plugins to the pinned store folder.
      const folder = join(pluginDir, installed.contentHash)
      const result = await installStagedPluginTree({
        pluginsDir,
        stagingDir: folder,
        hostVersion: options.hostVersion,
        source: { kind: 'local-path', path: folder },
        resolvedCommit: null,
        identity: { pluginKey },
        adoptBundledFolder: true,
        blockedPluginReason: options.blockedPluginReason
      })
      if (!result.ok) {
        // Stop before retirement so a failed migration can be retried without losing profile data.
        throw new Error(`Cannot migrate ${pluginKey}: ${result.error}`)
      }
      changed = true
    }
    return changed
  })
  if (migrated) {
    await refreshPlugins()
  }
  return bootstrapBundledPlugins(options)
}
