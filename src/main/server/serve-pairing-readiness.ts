import type { OrcaRuntimeRpcServer } from '../runtime/rpc/server/runtime-rpc'
import { resolveAdvertisedPairingEndpoint } from '../runtime/rpc/server/pairing/network/pairing-endpoint'
import { assertServeProjectRoot, renderServePairingQr } from './serve-pairing-output'
import { servePairingFilePath } from '../../shared/remote-runtime/serve-supervisor/serve-pairing-file-env'
import { removeServePairingFile, writeServePairingFile } from './serve-pairing-file'
import type { ServePairingReadiness, ServeReadiness, ServeReadinessOutput } from './serve-readiness'

export async function buildServePairingReadiness(
  options: {
    pairingAddress?: string | null
    noPairing?: boolean
    mobilePairing?: boolean
    grantDesktopControl?: boolean
  },
  rpc: Pick<OrcaRuntimeRpcServer, 'getWebSocketEndpoint' | 'createPairingOffer'>
): Promise<Pick<ServeReadiness, 'boundEndpoint' | 'advertisedEndpoint' | 'pairing'>> {
  const boundEndpoint = rpc.getWebSocketEndpoint()
  const advertised = boundEndpoint
    ? resolveAdvertisedPairingEndpoint(boundEndpoint, options.pairingAddress)
    : null
  const offer = options.noPairing
    ? ({
        available: false,
        reason: 'disabled_by_operator',
        guidance: 'Restart without --no-pairing to create a client pairing offer.'
      } as const)
    : rpc.createPairingOffer({
        address: options.pairingAddress,
        name: `${options.mobilePairing ? 'Mobile' : 'CLI'} ${new Date().toLocaleDateString()}`,
        scope: options.mobilePairing ? 'mobile' : 'runtime',
        grants: options.grantDesktopControl ? ['desktop-control'] : []
      })

  const pairing: ServePairingReadiness = offer.available
    ? {
        available: true,
        url: offer.pairingUrl,
        endpoint: offer.endpoint,
        deviceId: offer.deviceId,
        webClientUrl: offer.webClientUrl,
        scope: options.mobilePairing ? 'mobile' : 'runtime',
        qr: options.mobilePairing ? await renderServePairingQr(offer.pairingUrl) : null
      }
    : offer

  return {
    boundEndpoint,
    advertisedEndpoint: advertised?.ok ? advertised.endpoint : null,
    pairing: await divertPairingToFile(pairing)
  }
}

/** Keeps the pairing secret out of stdout, and so out of service logs, when a file receives it. */
async function divertPairingToFile(pairing: ServePairingReadiness): Promise<ServePairingReadiness> {
  const path = servePairingFilePath(process.env)
  if (!path) {
    return pairing
  }
  if (!pairing.available) {
    await removeServePairingFile(path)
    return pairing
  }
  await writeServePairingFile(path, pairing)
  return {
    available: false,
    reason: 'written_to_file',
    guidance: `Pairing written to ${path}.`
  }
}

export function servePublishMode(options: {
  recipeJson?: boolean
  projectRoot?: string | null
  json?: boolean
}): ServeReadinessOutput {
  return options.recipeJson && options.projectRoot
    ? { mode: 'recipe-json', projectRoot: assertServeProjectRoot(options.projectRoot) }
    : { mode: options.json ? 'json' : 'human' }
}
