import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import type { CdpCommandSender } from '../../../browser/cdp/debugger/cdp-command-sender'
import type { ExternalChromiumPageState } from './external-chromium-tab-projection'

// Chromium announces no title change, and a title can follow the load.
const LATE_TITLE_MS = 500

const NavigationHistory = lazyZodSchema(() =>
  z.object({
    currentIndex: z.number(),
    entries: z.array(z.object({ url: z.string(), title: z.string() }))
  })
)

/** The address, title and history position the page's toolbar shows; a page not yet titled has none. */
export async function readExternalChromiumPageState(
  send: CdpCommandSender
): Promise<ExternalChromiumPageState> {
  const history = NavigationHistory.parse(await send('Page.getNavigationHistory'))
  const entry = history.entries[history.currentIndex]
  return {
    ...(entry?.title ? { url: entry.url, title: entry.title } : {}),
    canGoBack: history.currentIndex > 0,
    canGoForward: history.currentIndex < history.entries.length - 1
  }
}

/** Re-reads the page's state when it loads or moves, and once more for a title that came late. */
export function watchExternalChromiumPageState(
  send: CdpCommandSender,
  onState: (state: ExternalChromiumPageState) => void
): { changed: () => void; setLoading: (loading: boolean) => void; dispose: () => void } {
  let loading = false
  let lateRead: ReturnType<typeof setTimeout> | undefined
  const publish = (): void => {
    void readExternalChromiumPageState(send).then(
      (state) => onState({ ...state, loading }),
      () => {}
    )
  }
  return {
    changed: () => {
      publish()
      clearTimeout(lateRead)
      lateRead = setTimeout(publish, LATE_TITLE_MS)
    },
    setLoading: (next) => {
      loading = next
      publish()
    },
    dispose: () => clearTimeout(lateRead)
  }
}
