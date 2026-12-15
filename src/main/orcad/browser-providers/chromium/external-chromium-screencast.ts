import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { BrowserScreencastResult } from '../../../../shared/browser/runtime/runtime-browser-contracts'
import type { BrowserScreencastDialogResult } from '../../../../shared/browser/runtime/runtime-browser-screencast-contracts'
import {
  BrowserScreencastOpcode,
  decodeBrowserScreencastControlMessage
} from '../../../../shared/browser/screencast/browser-screencast-protocol'
import { errorMessage } from '../../../../shared/errors/error-message'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { BrowserError } from '../../../browser/browser-error'
import { readFrameMetadata } from '../../../browser/cdp/screencast/browser-screencast-frame-metadata'
import { createBrowserScreencastFramePacer } from '../../../browser/cdp/screencast/browser-screencast-frame-pacer'
import { readBrowserScreencastImageSize } from '../../../browser/cdp/screencast/browser-screencast-image-size'
import type { BrowserScreencastViewport } from '../../../browser/cdp/screencast/browser-screencast-stream-types'
import {
  hasScreencastViewportSize,
  normalizeScreencastFrameBudget,
  normalizeScreencastViewport
} from '../../../runtime/browser/screencast/browser-screencast-budget'
import type {
  BrowserScreencastParams,
  BrowserScreencastStartResult
} from '../../../runtime/browser/screencast/browser-screencast-contracts'
import { mintBrowserScreencastSubscriptionId } from '../../../runtime/browser/screencast/browser-screencast-subscription-id'
import type { RpcBinarySender } from '../../../runtime/rpc/transports/rpc-binary-sender'
import { createViewportLossGuard } from './external-chromium-viewport-loss'
import { attachExternalChromiumPage, type OpenedTargets } from './external-chromium-page-attachment'
import { externalChromiumDialogEvent } from './external-chromium-dialog-event'
import { createExternalChromiumFrameDelivery } from './external-chromium-frame-delivery'
import {
  readExternalChromiumPageState,
  watchExternalChromiumPageState
} from './external-chromium-page-state'
import type { ExternalChromiumPageState } from './external-chromium-tab-projection'

const MAX_BUFFERED_EVENTS = 64

const ScreencastFrameEvent = lazyZodSchema(() =>
  z.object({ data: z.string(), metadata: z.unknown(), sessionId: z.number() })
)
export type ExternalChromiumScreencastStream = {
  sendBinary: RpcBinarySender
  registerBinaryMessageHandler?: (handler: (bytes: Uint8Array) => void) => () => void
  emit?: (event: BrowserScreencastResult) => void
  pairedDeviceId?: string
}

/** Viewers of one page: the newest size wins, and a leaving viewer must not undo the others'. */
export type ExternalChromiumPageViewers = Set<{ reapplyViewport: () => void }>

/** Streams one page over a CDP session of its own, beside the driver's, to one viewer. */
export async function startExternalChromiumScreencast(input: {
  cdpUrl: string
  targetId: string
  publicPageId: string
  params: BrowserScreencastParams
  stream: ExternalChromiumScreencastStream
  viewers: ExternalChromiumPageViewers
  describeTab: () => Record<string, unknown>
  /** A dialog already up: it blocks the page, so the viewer must be able to answer it first. */
  openDialog: BrowserScreencastDialogResult | null
  onWindowOpened: (readOpenedTargets: () => Promise<OpenedTargets>) => void
  onPageState: (state: ExternalChromiumPageState) => void
}): Promise<BrowserScreencastStartResult> {
  const { params, stream, viewers } = input
  const budget = normalizeScreencastFrameBudget(params)
  let viewport = normalizeScreencastViewport(params)
  const subscriptionId = mintBrowserScreencastSubscriptionId(input.publicPageId, randomUUID())

  let stopped = false
  let eventsOpen = false
  let viewportUpdate = 0
  let beginAfterDialog: (() => void) | null = null
  const bufferedEvents: BrowserScreencastResult[] = []
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })

  const emit = (event: BrowserScreencastResult): void => {
    if (stopped) {
      return
    }
    if (eventsOpen) {
      stream.emit?.(event)
    } else if (bufferedEvents.length < MAX_BUFFERED_EVENTS) {
      bufferedEvents.push(event)
    }
  }

  const page = await attachExternalChromiumPage(input.cdpUrl, input.targetId, {
    onEvent: (method, eventParams) => handlePageEvent(method, eventParams),
    onInfo: (info) => !stopped && input.onPageState(info),
    onClosed: () => stop()
  })

  const delivery = createExternalChromiumFrameDelivery({
    subscriptionId,
    stream,
    creditsFrames: params.frameAck === 1
  })
  const pacer = createBrowserScreencastFramePacer({
    sendCommand: page.send,
    options: {
      format: params.format,
      ...budget,
      holdPaint: () => () => {},
      onFrame: delivery.deliver
    },
    isClosed: () => stopped,
    isStopping: () => stopped,
    readZoomFactor: () => 1
  })

  const sizeGuard = createViewportLossGuard()

  const pageState = watchExternalChromiumPageState(
    page.send,
    (state) => !stopped && input.onPageState(state)
  )

  function handleFrame(eventParams: unknown): void {
    const event = ScreencastFrameEvent.safeParse(eventParams)
    if (!event.success) {
      return
    }
    const { data, sessionId } = event.data
    const metadata = readFrameMetadata(event.data.metadata)
    if ([...viewers].at(-1) === viewer && sizeGuard.lost(viewport, metadata)) {
      pacer.ackFrame(sessionId)
      viewer.reapplyViewport()
      return
    }
    if (pacer.isDuplicateRawLiveFrame(data, metadata)) {
      pacer.paceDuplicateAck(sessionId)
      return
    }
    const image = Buffer.from(data, 'base64')
    const size = readBrowserScreencastImageSize(image, params.format)
    pacer.queueFrame({
      metadata: {
        ...metadata,
        ...(size ? { imageWidth: size.width, imageHeight: size.height } : {})
      },
      image,
      sessionId,
      rawBase64: data,
      rawMetadata: metadata
    })
  }

  function handlePageEvent(method: string, eventParams: unknown): void {
    if (stopped) {
      return
    }
    switch (method) {
      case 'Page.screencastFrame':
        handleFrame(eventParams)
        return
      case 'Page.frameStartedLoading':
      case 'Page.frameStoppedLoading': {
        const frameId = z.object({ frameId: z.string() }).safeParse(eventParams).data?.frameId
        // A page target's main frame carries the target's id.
        if (frameId === input.targetId) {
          pageState.setLoading(method === 'Page.frameStartedLoading')
        }
        return
      }
      case 'Page.navigatedWithinDocument':
      case 'Page.domContentEventFired':
      case 'Page.loadEventFired':
        pageState.changed()
        return
      case 'Page.javascriptDialogOpening': {
        const dialog = externalChromiumDialogEvent(eventParams)
        if (dialog) {
          emit(dialog)
        }
        return
      }
      case 'Page.javascriptDialogClosed':
        emit({ type: 'dialogClosed' })
        beginAfterDialog?.()
        return
      case 'Page.windowOpen':
        input.onWindowOpened(page.readOpenedTargets)
        return
      case 'Inspector.targetCrashed':
        emit({ type: 'error', message: 'The browser page crashed. Reload it to continue.' })
        stop()
    }
  }

  const applyViewport = async (): Promise<void> => {
    if (!hasScreencastViewportSize(viewport)) {
      return
    }
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.viewportWidth,
      height: viewport.viewportHeight,
      deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
      mobile: viewport.mobile === true
    })
  }
  const viewer = { reapplyViewport: () => void applyViewport().catch(() => {}) }

  const updateViewport = async (next: BrowserScreencastViewport): Promise<void> => {
    viewport = next
    // The newest size wins, also when an older viewer leaves later.
    viewers.delete(viewer)
    viewers.add(viewer)
    await applyViewport()
  }

  function handleControlMessage(bytes: Uint8Array): void {
    const message = decodeBrowserScreencastControlMessage(bytes)
    if (stopped || !message) {
      return
    }
    if (message.opcode === BrowserScreencastOpcode.Ack) {
      delivery.acknowledge(message.seq)
      return
    }
    const { requestId } = message
    const next = normalizeScreencastViewport(message)
    const update = ++viewportUpdate
    updateViewport(next).then(
      () =>
        update === viewportUpdate &&
        emit({ type: 'viewportUpdated', ...next, ...(requestId ? { requestId } : {}) }),
      (error: unknown) =>
        update === viewportUpdate &&
        emit({
          type: 'viewportUpdateFailed',
          message: errorMessage(error),
          ...(requestId ? { requestId } : {})
        })
    )
  }

  let stopBinaryControl: (() => void) | null = null
  function stop(): void {
    if (stopped) {
      return
    }
    stopped = true
    pageState.dispose()
    pacer.clearPending()
    delivery.dispose()
    stopBinaryControl?.()
    viewers.delete(viewer)
    // Detaching drops this session's size override for the whole page, the remaining viewers' too.
    void page.close().finally(() => [...viewers].at(-1)?.reapplyViewport())
    resolveDone()
  }

  const begin = async (): Promise<void> => {
    // Chromium paints only a window's front tab; this keeps every streamed page visible.
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await updateViewport(viewport)
    await page.send('Page.startScreencast', {
      format: params.format,
      quality: budget.quality,
      maxWidth: budget.maxWidth,
      maxHeight: budget.maxHeight,
      everyNthFrame: budget.everyNthFrame
    })
    input.onPageState(await readExternalChromiumPageState(page.send))
  }

  try {
    const enabled = page.send('Page.enable')
    if (input.openDialog) {
      // Chromium answers nothing until the dialog closes, but already reports that close.
      enabled.catch(() => {})
      emit(input.openDialog)
      beginAfterDialog = () => {
        beginAfterDialog = null
        begin().catch((error: unknown) => {
          emit({ type: 'error', message: errorMessage(error) })
          stop()
        })
      }
    } else {
      await enabled
      await begin()
    }
  } catch (error) {
    stop()
    throw error
  }
  if (stopped) {
    throw new BrowserError('browser_tab_closed', 'Browser tab is no longer available.')
  }
  if (params.binaryControl === 1 && stream.registerBinaryMessageHandler) {
    try {
      stopBinaryControl = stream.registerBinaryMessageHandler(handleControlMessage)
    } catch {
      // A shared connection already owns its binary frames; the viewer falls back to RPC.
    }
  }

  return {
    subscriptionId,
    ready: {
      type: 'ready',
      subscriptionId,
      browserPageId: input.publicPageId,
      format: params.format,
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: externalChromiumTabInfo builds every required BrowserTabInfo field.
      tab: input.describeTab() as Extract<BrowserScreencastResult, { type: 'ready' }>['tab'],
      ...(params.frameAck === 1 ? { frameAck: true as const } : {}),
      ...(stopBinaryControl ? { binaryControl: true as const } : {})
    },
    flushPendingFrame: () => {
      delivery.open()
    },
    startViewerEvents: () => {
      eventsOpen = true
      for (const event of bufferedEvents.splice(0)) {
        stream.emit?.(event)
      }
    },
    session: { done, stop, updateViewport }
  }
}
