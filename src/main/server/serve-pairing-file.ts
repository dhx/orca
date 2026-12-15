import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { ServePairingReadiness } from './serve-readiness'

/**
 * Refuses a parent another user could write to: they could swap the file between our write and the
 * proxy's read. Windows ACLs are not modeled here.
 */
async function assertTrustedParent(directory: string): Promise<void> {
  const stats = await lstat(directory)
  if (!stats.isDirectory()) {
    throw new Error(`Pairing file directory ${directory} is not a directory.`)
  }
  if (process.platform === 'win32') {
    return
  }
  const uid = process.getuid?.()
  if ((uid !== undefined && stats.uid !== uid && stats.uid !== 0) || (stats.mode & 0o022) !== 0) {
    throw new Error(
      `Pairing file directory ${directory} must be owned by this user and not writable by group or others.`
    )
  }
}

/** Writes the offer owner-only and atomically, so a reader never sees a partial or foreign-readable file. */
export async function writeServePairingFile(
  path: string,
  pairing: Extract<ServePairingReadiness, { available: true }>
): Promise<void> {
  if (!isAbsolute(path)) {
    throw new Error('ORCA_SERVE_PAIRING_FILE must be an absolute path.')
  }
  const directory = dirname(path)
  await assertTrustedParent(directory)
  const body = JSON.stringify({
    type: 'orca_pairing',
    schemaVersion: 1,
    endpoint: pairing.endpoint,
    pairingUrl: pairing.url,
    webClientUrl: pairing.webClientUrl,
    deviceId: pairing.deviceId,
    scope: pairing.scope
  })
  const temporary = join(directory, `.orca-pairing-${randomBytes(12).toString('hex')}.tmp`)
  // Exclusive create never reuses or follows an existing entry at the temporary name.
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  let created = false
  try {
    const handle = await open(temporary, flags, 0o600)
    created = true
    try {
      await handle.chmod(0o600)
      await handle.writeFile(`${body}\n`)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
    created = false
  } finally {
    if (created) {
      await rm(temporary, { force: true })
    }
  }
}

/** A start without a pairing must not leave the previous one for the proxy to hand out. */
export async function removeServePairingFile(path: string): Promise<void> {
  await rm(path, { force: true })
}
