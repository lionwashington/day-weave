const semver = '(\\d+\\.\\d+\\.\\d+(?:-[a-zA-Z0-9.-]+)?)'
const release = new RegExp(`^${semver}$`)

export function compareVersions(a, b) {
  if (!release.test(a) || !release.test(b)) throw new Error('invalid_version')
  const ac = a.split('-')[0], bc = b.split('-')[0]
  const ap = a.includes('-') ? a.slice(ac.length + 1) : undefined
  const bp = b.includes('-') ? b.slice(bc.length + 1) : undefined
  for (let i = 0; i < 3; i++) {
    const x = BigInt(ac.split('.')[i]), y = BigInt(bc.split('.')[i])
    if (x !== y) return x > y ? 1 : -1
  }
  if (ap === bp) return 0
  if (ap === undefined || bp === undefined) return ap === undefined ? 1 : -1
  const x = ap.split('.'), y = bp.split('.')
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === y[i]) continue
    if (x[i] === undefined || y[i] === undefined) return x[i] === undefined ? -1 : 1
    const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i])
    if (xn && yn) return BigInt(x[i]) > BigInt(y[i]) ? 1 : -1
    if (xn !== yn) return xn ? -1 : 1
    return x[i] > y[i] ? 1 : -1
  }
  return 0
}
