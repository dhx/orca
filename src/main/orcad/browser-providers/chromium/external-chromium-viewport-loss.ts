import type { BrowserScreencastFrameMetadata } from '../../../../shared/browser/screencast/browser-screencast-protocol'
import type { BrowserScreencastViewport } from '../../../browser/cdp/screencast/browser-screencast-stream-types'

// A page that keeps another size, such as one an agent sets, must not be fought forever.
const MAX_CONSECUTIVE_LOSSES = 5

/**
 * Chromium drops the size override when a page hidden by another tab returns to the front, and
 * paints it at the window's size; the same override sent again restores it.
 */
export function createViewportLossGuard(): {
  lost: (viewport: BrowserScreencastViewport, frame: BrowserScreencastFrameMetadata) => boolean
} {
  let losses = 0
  return {
    lost: ({ viewportWidth, viewportHeight, mobile }, { deviceWidth, deviceHeight }) => {
      const matches =
        mobile === true ||
        viewportWidth === undefined ||
        viewportHeight === undefined ||
        deviceWidth === undefined ||
        deviceHeight === undefined ||
        (Math.abs(deviceWidth - viewportWidth) <= 1 && Math.abs(deviceHeight - viewportHeight) <= 1)
      if (matches) {
        losses = 0
        return false
      }
      losses += 1
      return losses <= MAX_CONSECUTIVE_LOSSES
    }
  }
}
