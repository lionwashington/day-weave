import { runChannelDaemon } from '../core/src/daemon.ts'
import { options } from './whatsapp-platform.ts'
import { LinkedChannel } from './linked-channel.ts'
import { driver, showQR } from './linked-driver.ts'

process.umask(0o077)
if (process.argv[2] === '--check-driver') {
  // No network, installed state, credentials or actual QR. Check the bundled
  // WASM, SQLite driver and the no-auto-connect socket lifecycle before publish.
  const device = await driver({file:':memory:',login:true,update:()=>{},incoming:()=>{}})
  if (device.online()) throw Error('Unexpected connection')
  await device.save()
  await device.close()
  process.exit(0)
}
try {
  const login = process.argv[2] === '--login'
  if (login && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error()
  const config = options(driver)
  if (!login) runChannelDaemon(config)
  else {
    if (!(config.platform instanceof LinkedChannel)) throw new Error()
    // Avoid leaving a pairing code in normal terminal scrollback.
    process.stdout.write('\x1b[?1049h')
    const restore = () => process.stdout.write('\x1b[?1049l')
    const cancel = () => { restore(); process.exit(130) }
    process.once('SIGINT',cancel)
    try { await config.platform.login(showQR) }
    finally { process.off('SIGINT',cancel); restore() }
    console.log('WhatsApp service number verified and linked. Start the channel.')
  }
} catch {
  // YAML errors can include entire lines of secrets.yaml.
  console.error('WhatsApp unavailable: check transport, private secrets.yaml (0600), service/owner numbers, terminal and session state')
  process.exit(1)
}
