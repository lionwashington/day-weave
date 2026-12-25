// Import before the daemon: attachments are resolved at module load and
// authentication at HTTP app creation. Never inherit the host installation.
import { after } from 'node:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(realpathSync(tmpdir()), 'ka-channel-test-'))
const previous = {...process.env}
Object.assign(process.env, {
  KA_HOME: root, KA_CONFIG_DIR: join(root,'config'), KA_STATE_DIR: join(root,'state'),
  KA_CONFIG: join(root,'config','config.yaml'),
})
after(() => {
  process.env = previous
  rmSync(root, {recursive:true, force:true})
})
