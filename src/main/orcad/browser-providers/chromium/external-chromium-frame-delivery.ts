import { readBrowserScreencastFrameSeq } from '../../../../shared/browser/screencast/browser-screencast-protocol'
import {
  createBrowserScreencastFrameCredit,
  registerBrowserScreencastFrameCredit
} from '../../../runtime/browser/screencast/browser-screencast-frame-credit'
import { sendRemoteBrowserScreencastFrame } from '../../../runtime/browser/screencast/remote-browser-screencast-frame-admission'
import type { RpcBinarySender } from '../../../runtime/rpc/transports/rpc-binary-sender'

type ExternalChromiumFrameDelivery = {
  /** Frames wait until the viewer has seen `ready`. */
  open: () => void
  /** False when the viewer cannot take the frame yet; the pacer then holds the newest and retries. */
  deliver: (bytes: Uint8Array<ArrayBufferLike>) => boolean
  acknowledge: (seq: number) => void
  dispose: () => void
}

export function createExternalChromiumFrameDelivery(input: {
  subscriptionId: string
  stream: { sendBinary: RpcBinarySender; pairedDeviceId?: string }
  creditsFrames: boolean
}): ExternalChromiumFrameDelivery {
  const { subscriptionId, stream, creditsFrames } = input
  let opened = false
  const credit = createBrowserScreencastFrameCredit({ onCreditAvailable: () => {} })
  const release = creditsFrames
    ? registerBrowserScreencastFrameCredit(subscriptionId, stream.pairedDeviceId, credit)
    : credit.dispose
  return {
    open: () => {
      opened = true
    },
    deliver: (bytes) => {
      if (!opened || (creditsFrames && !credit.canSend())) {
        return false
      }
      const outcome = sendRemoteBrowserScreencastFrame(stream.sendBinary, bytes)
      if (outcome === 'backlogged' || outcome === 'refused') {
        return false
      }
      const seq = outcome === 'handled' ? readBrowserScreencastFrameSeq(bytes) : null
      if (creditsFrames && seq !== null) {
        credit.recordSent(seq)
      }
      return true
    },
    acknowledge: credit.acknowledge,
    dispose: release
  }
}
