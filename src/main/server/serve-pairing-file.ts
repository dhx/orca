import { chmod, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { ServePairingReadiness } from './serve-readiness'

/** A reverse proxy that signs users in reads the pairing here instead of from the server's logs. */
export const ORCA_SERVE_PAIRING_FILE_ENV = 'ORCA_SERVE_PAIRING_FILE'

export function servePairingFilePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const path = env[ORCA_SERVE_PAIRING_FILE_ENV]?.trim()
  return path ? path : null
}

/** Writes the offer owner-only and atomically, so a reader never sees a partial or foreign-readable file. */
export async function writeServePairingFile(
  path: string,
  pairing: Extract<ServePairingReadiness, { available: true }>
): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`)
  const body = JSON.stringify({
    type: 'orca_pairing',
    schemaVersion: 1,
    endpoint: pairing.endpoint,
    pairingUrl: pairing.url,
    webClientUrl: pairing.webClientUrl,
    deviceId: pairing.deviceId,
    scope: pairing.scope
  })
  const handle = await open(temporary, 'w', 0o600)
  try {
    // An existing temporary keeps its old mode under open(); reset it before writing secrets.
    await chmod(temporary, 0o600)
    await handle.writeFile(`${body}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}
