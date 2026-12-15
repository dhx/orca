import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getServeOptionValidationError } from '../../shared/remote-runtime/serve-supervisor/serve-option-validation'
import { buildServePairingReadiness } from './serve-pairing-readiness'
import { renderServeReadiness } from './serve-readiness'

const SECRET_URL = 'orca://pair#secret-token'
const posix = process.platform !== 'win32'

function startServe(noPairing = false): ReturnType<typeof buildServePairingReadiness> {
  return buildServePairingReadiness(
    { noPairing },
    {
      getWebSocketEndpoint: () => 'ws://127.0.0.1:6768',
      createPairingOffer: () => ({
        available: true,
        pairingUrl: SECRET_URL,
        endpoint: 'wss://desk.example/_orca/',
        deviceId: 'device-1',
        webClientUrl: `https://desk.example/_orca/web-index.html#pairing=${SECRET_URL}`,
        offerExpiresAt: null
      })
    }
  )
}

describe('ORCA_SERVE_PAIRING_FILE', () => {
  const dirs: string[] = []
  afterEach(() => {
    delete process.env.ORCA_SERVE_PAIRING_FILE
    for (const dir of dirs.splice(0)) {
      chmodSync(dir, 0o700)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function pairingPath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'orca-pairing-file-'))
    dirs.push(dir)
    const path = join(dir, 'pairing.json')
    process.env.ORCA_SERVE_PAIRING_FILE = path
    return path
  }

  it('writes the offer owner-only and keeps its secret out of the readiness output', async () => {
    const path = pairingPath()
    writeFileSync(path, 'stale', { mode: 0o644 })

    const readiness = await startServe()

    expect(JSON.parse(readFileSync(path, 'utf8')).pairingUrl).toBe(SECRET_URL)
    if (posix) {
      expect(statSync(path).mode & 0o777).toBe(0o600)
    }
    const full = { runtimeId: 'r', managedWslCliReconciliation: 'settled' as const, ...readiness }
    for (const mode of ['human', 'json'] as const) {
      expect(renderServeReadiness(full, { mode })).not.toContain('secret-token')
    }
  })

  it('removes the previous pairing when a start has none', async () => {
    const path = pairingPath()
    await startServe()

    await startServe(true)

    expect(existsSync(path)).toBe(false)
  })

  it.skipIf(!posix)('refuses a directory others can write and leaves nothing in it', async () => {
    const dir = dirname(pairingPath())
    chmodSync(dir, 0o777)

    await expect(startServe()).rejects.toThrow(/not writable by group or others/)
    expect(readdirSync(dir)).toEqual([])
  })

  it('rejects --recipe-json, which needs the pairing on stdout', () => {
    expect(
      getServeOptionValidationError({
        noPairing: false,
        mobilePairing: false,
        recipeJson: true,
        pairingFile: true,
        projectRoot: '/repo'
      })
    ).toMatch(/ORCA_SERVE_PAIRING_FILE/)
  })
})
