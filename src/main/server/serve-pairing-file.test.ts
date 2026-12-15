import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServePairingReadiness } from './serve-pairing-readiness'
import { renderServeReadiness } from './serve-readiness'

const SECRET_URL = 'orca://pair#secret-token'

describe('ORCA_SERVE_PAIRING_FILE', () => {
  const dirs: string[] = []
  afterEach(() => {
    delete process.env.ORCA_SERVE_PAIRING_FILE
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes the offer owner-only and keeps its secret out of the readiness output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-pairing-file-'))
    dirs.push(dir)
    const path = join(dir, 'pairing.json')
    // A world-readable leftover must not keep its mode once it holds the secret.
    writeFileSync(path, 'stale', { mode: 0o644 })
    process.env.ORCA_SERVE_PAIRING_FILE = path

    const readiness = await buildServePairingReadiness(
      {},
      {
        getWebSocketEndpoint: () => 'ws://127.0.0.1:6768',
        createPairingOffer: () => ({
          available: true,
          pairingUrl: SECRET_URL,
          endpoint: 'wss://desk.example/_orca',
          deviceId: 'device-1',
          webClientUrl: `https://desk.example/_orca/web-index.html#pairing=${SECRET_URL}`,
          offerExpiresAt: null
        })
      }
    )

    const written = JSON.parse(readFileSync(path, 'utf8'))
    expect(written.pairingUrl).toBe(SECRET_URL)
    expect(written.webClientUrl).toContain(SECRET_URL)
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
    }
    const full = { runtimeId: 'r', managedWslCliReconciliation: 'settled' as const, ...readiness }
    for (const mode of ['human', 'json'] as const) {
      expect(renderServeReadiness(full, { mode })).not.toContain('secret-token')
    }
  })
})
