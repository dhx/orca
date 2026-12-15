/** A reverse proxy that signs users in reads the pairing here instead of from the server's logs. */
export const ORCA_SERVE_PAIRING_FILE_ENV = 'ORCA_SERVE_PAIRING_FILE'

export function servePairingFilePath(env: Record<string, string | undefined>): string | null {
  const path = env[ORCA_SERVE_PAIRING_FILE_ENV]?.trim()
  return path ? path : null
}
