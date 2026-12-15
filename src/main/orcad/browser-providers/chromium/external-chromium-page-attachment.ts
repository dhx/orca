import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { BrowserError } from '../../../browser/browser-error'
import type { CdpCommandSender } from '../../../browser/cdp/debugger/cdp-command-sender'
import type {
  AgentBrowserTab,
  ExternalChromiumBrowserSession
} from './external-chromium-browser-session'
import {
  AgentBrowserCdpUrl,
  AttachedSession,
  cdpCaller,
  openCdpSocket
} from './external-chromium-page-cdp'

const TargetInfoChanged = lazyZodSchema(() =>
  z.object({
    targetInfo: z.object({ targetId: z.string(), url: z.string(), title: z.string() })
  })
)
const OpenTargets = lazyZodSchema(() =>
  z.object({
    targetInfos: z.array(
      z.object({
        targetId: z.string(),
        url: z.string(),
        title: z.string(),
        openerId: z.string().optional()
      })
    )
  })
)

/** The windows a page opened, by target id. */
export type OpenedTargets = ReadonlyMap<string, { url: string; title: string }>

export type AttachedExternalChromiumPage = {
  send: CdpCommandSender
  /** Windows this page opened, `noopener` links included. */
  readOpenedTargets: () => Promise<OpenedTargets>
  /** Resolves once the socket is gone, and with it every override this session set on the page. */
  close: () => Promise<void>
}

/** A CDP session that stays open on one page and hears its events. */
export async function attachExternalChromiumPage(
  cdpUrl: string,
  targetId: string,
  listener: {
    onEvent: (method: string, params: unknown) => void
    /** The page went elsewhere; Chromium names it by address until its title arrives, unannounced. */
    onInfo: (info: { url: string; title: string }) => void
    onClosed: () => void
  }
): Promise<AttachedExternalChromiumPage> {
  const socket = await openCdpSocket(cdpUrl, undefined)
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
  const close = (): Promise<void> => {
    socket.close()
    return closed
  }
  let sessionId: string | undefined
  const { call } = cdpCaller(socket, undefined, (event) => {
    if (event.method === 'Target.detachedFromTarget') {
      if (AttachedSession.safeParse(event.params).data?.sessionId === sessionId) {
        void close()
      }
    } else if (event.method === 'Target.targetInfoChanged') {
      const info = TargetInfoChanged.safeParse(event.params).data?.targetInfo
      if (info?.targetId === targetId) {
        listener.onInfo({ url: info.url, title: info.title })
      }
    } else if (event.sessionId !== undefined && event.sessionId === sessionId) {
      listener.onEvent(event.method, event.params)
    }
  })
  try {
    const attached = AttachedSession.parse(
      await call('Target.attachToTarget', { targetId, flatten: true })
    )
    sessionId = attached.sessionId
    await call('Target.setDiscoverTargets', { discover: true })
  } catch (error) {
    socket.terminate()
    throw error
  }
  void closed.then(listener.onClosed)
  return {
    send: (method, params) => call(method, params, sessionId),
    readOpenedTargets: async () => {
      const { targetInfos } = OpenTargets.parse(await call('Target.getTargets'))
      return new Map(
        targetInfos
          .filter((info) => info.openerId === targetId)
          .map(({ targetId: id, url, title }) => [id, { url, title }])
      )
    },
    close
  }
}

/** Where to attach a session of one's own: the driver's browser endpoint and the page's target. */
export async function readExternalChromiumPageEndpoint(
  session: Pick<ExternalChromiumBrowserSession, 'run' | 'readTabs'>,
  agentPageId: string
): Promise<{ cdpUrl: string; targetId: string; tab: AgentBrowserTab }> {
  const { cdpUrl } = AgentBrowserCdpUrl.parse(await session.run(['get', 'cdp-url']))
  const tab = (await session.readTabs()).find((candidate) => candidate.tabId === agentPageId)
  if (!tab?.targetId) {
    throw new BrowserError('browser_tab_not_found', `Browser tab ${agentPageId} is not open.`)
  }
  return { cdpUrl, targetId: tab.targetId, tab }
}
