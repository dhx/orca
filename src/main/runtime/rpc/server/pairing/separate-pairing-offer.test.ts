// A gateway hands one link per signed-in browser: two browsers must never receive the same credential.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { removeTreeSync } from '../../../../../shared/file-write/windows-transient-lock-removal'
import { DeviceRegistry } from './device-registry'

const NOW = 1_800_000_000_000
const FIVE_MINUTES = 5 * 60_000

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orca-separate-offer-'))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
  removeTreeSync(dir)
})

it('gives every recipient its own link, never re-shows it, and lets it lapse unused', () => {
  const registry = new DeviceRegistry(dir)
  const separate = (): { deviceId: string; token: string } =>
    registry.getOrCreatePendingDevice('Browser', 'runtime', 'network', [], {
      offerTtlMs: FIVE_MINUTES,
      separate: true
    })
  const first = separate()
  const second = separate()
  expect(second.token).not.toBe(first.token)
  expect(registry.validateToken(first.token)?.deviceId).toBe(first.deviceId)

  // Settings asks for an expiring offer with the same grants; it must not receive a browser's link.
  const shared = registry.getOrCreatePendingDevice('Desktop', 'runtime', 'network', [], {
    offerTtlMs: FIVE_MINUTES
  })
  expect([first.token, second.token]).not.toContain(shared.token)

  vi.setSystemTime(NOW + FIVE_MINUTES)
  expect(registry.validateToken(first.token)).toBeNull()
  const third = separate()
  expect(registry.listDevices().map((device) => device.deviceId)).toEqual([third.deviceId])
})
