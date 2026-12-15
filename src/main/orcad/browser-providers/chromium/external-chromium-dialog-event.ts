import { z } from 'zod'
import type { BrowserScreencastDialogResult } from '../../../../shared/browser/runtime/runtime-browser-screencast-contracts'
import type {
  AgentBrowserTab,
  ExternalChromiumBrowserSession
} from './external-chromium-browser-session'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'

const DialogOpeningEvent = lazyZodSchema(() =>
  z.object({
    url: z.string().optional(),
    type: z.string(),
    message: z.string(),
    defaultPrompt: z.string().optional()
  })
)

function dialogOrigin(url: string | undefined): string | null {
  try {
    const { origin } = new URL(url ?? '')
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}

const DialogStatus = lazyZodSchema(() =>
  z.object({ hasDialog: z.literal(true), type: z.string(), message: z.string() }).passthrough()
)

/** The dialog the driver reports open on its active tab. */
export async function readExternalChromiumOpenDialog(
  session: Pick<ExternalChromiumBrowserSession, 'run'>,
  tab: Pick<AgentBrowserTab, 'active' | 'url'>
): Promise<BrowserScreencastDialogResult | null> {
  if (!tab.active) {
    return null
  }
  const status = DialogStatus.safeParse(await session.run(['dialog', 'status']).catch(() => null))
  return status.success ? externalChromiumDialogEvent({ ...status.data, url: tab.url }) : null
}

/** What a viewer shows for CDP's `Page.javascriptDialogOpening`. */
export function externalChromiumDialogEvent(params: unknown): BrowserScreencastDialogResult | null {
  const dialog = DialogOpeningEvent.safeParse(params)
  return dialog.success
    ? {
        type: 'dialog',
        dialogType: dialog.data.type,
        message: dialog.data.message,
        defaultPromptText: dialog.data.defaultPrompt ?? '',
        origin: dialogOrigin(dialog.data.url)
      }
    : null
}
