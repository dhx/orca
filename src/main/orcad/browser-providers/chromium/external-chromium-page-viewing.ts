import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserError } from '../../../browser/browser-error'
import type { RuntimeBrowserCommandHost } from '../../../runtime/browser/commands/browser-command-contracts'
import type {
  BrowserScreencastParams,
  BrowserScreencastStartResult
} from '../../../runtime/browser/screencast/browser-screencast-contracts'
import type { ExternalChromiumBrowserSession } from './external-chromium-browser-session'
import { readExternalChromiumOpenDialog } from './external-chromium-dialog-event'
import {
  readExternalChromiumPageEndpoint,
  type OpenedTargets
} from './external-chromium-page-attachment'
import {
  startExternalChromiumScreencast,
  type ExternalChromiumPageViewers,
  type ExternalChromiumScreencastStream
} from './external-chromium-screencast'
import type { ExternalChromiumPageRecord } from './external-chromium-tab-projection'
import type { ExternalChromiumTabRegistry } from './external-chromium-tab-registry'

const POPUP_LOOKUP_ATTEMPTS = 10
const POPUP_LOOKUP_DELAY_MS = 200
const POPUP_TITLE_DELAY_MS = 1_500

function isScreencastStream(value: unknown): value is ExternalChromiumScreencastStream {
  return (
    typeof value === 'object' &&
    value !== null &&
    'sendBinary' in value &&
    typeof value.sendBinary === 'function'
  )
}

/** What paired clients see of the engine's pages: their session tab rows and live streams. */
export class ExternalChromiumPageViewing {
  private readonly hosts = new Set<RuntimeBrowserCommandHost>()
  private readonly viewersByPage = new Map<string, ExternalChromiumPageViewers>()

  constructor(
    private readonly session: ExternalChromiumBrowserSession,
    private readonly tabs: ExternalChromiumTabRegistry,
    private readonly enqueue: <T>(operation: () => Promise<T>) => Promise<T>
  ) {}

  addHost(host: RuntimeBrowserCommandHost): void {
    this.hosts.add(host)
  }

  publishRows(worktreeId: string): void {
    for (const host of this.hosts) {
      host.notifyHeadlessBrowserSessionTabsChanged?.(worktreeId)
    }
  }

  retirePage(page: ExternalChromiumPageRecord): void {
    this.viewersByPage.delete(page.publicPageId)
    if (page.worktreeId) {
      for (const host of this.hosts) {
        host.retireRuntimeOwnedBrowserSessionTab?.(page.worktreeId, page.publicPageId)
      }
    }
  }

  /** Only the lookup joins the command queue: a stream must not hold up the page's commands. */
  async startScreencast(
    host: RuntimeBrowserCommandHost,
    [rawParams, stream]: unknown[]
  ): Promise<BrowserScreencastStartResult> {
    if (!isScreencastStream(stream)) {
      throw new BrowserError(
        'browser_error',
        'Browser screencast requires a binary streaming transport.'
      )
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the RPC layer parsed these with the Screencast schema.
    const params = rawParams as BrowserScreencastParams
    const { page, info, endpoint, openDialog } = await this.enqueue(async () => {
      const target = await this.tabs.resolveTargetPage(host, params)
      const info = await this.tabs.describePage(target)
      const endpoint = await readExternalChromiumPageEndpoint(this.session, target.agentPageId)
      const openDialog = await readExternalChromiumOpenDialog(this.session, endpoint.tab)
      return { page: target, info, endpoint, openDialog }
    })
    const viewers = this.viewersByPage.get(page.publicPageId) ?? new Set()
    this.viewersByPage.set(page.publicPageId, viewers)
    return startExternalChromiumScreencast({
      cdpUrl: endpoint.cdpUrl,
      targetId: endpoint.targetId,
      openDialog,
      publicPageId: page.publicPageId,
      params,
      stream,
      viewers,
      describeTab: () => ({ ...info, ...page.state }),
      onPageState: (state) => this.tabs.updatePageState(page, state),
      onWindowOpened: (readTargetIds) => void this.adoptPopups(page, readTargetIds).catch(() => {})
    })
  }

  /** A popup joins its opener's workspace, unfocused, once the driver lists it. */
  private async adoptPopups(
    { worktreeId }: ExternalChromiumPageRecord,
    readTargets: () => Promise<OpenedTargets>
  ): Promise<void> {
    for (let attempt = 0; attempt < POPUP_LOOKUP_ATTEMPTS; attempt += 1) {
      const targets = await readTargets()
      const popups = await this.enqueue(() => this.claimPopups(worktreeId, targets))
      if (popups.length > 0) {
        // Claimed before they loaded: name them once they have a title.
        await delay(POPUP_TITLE_DELAY_MS)
        const loaded = await readTargets()
        for (const { page, targetId } of popups) {
          this.tabs.updatePageState(page, loaded.get(targetId) ?? {})
        }
        return
      }
      await delay(POPUP_LOOKUP_DELAY_MS)
    }
  }

  private async claimPopups(
    worktreeId: string | undefined,
    targets: OpenedTargets
  ): Promise<{ page: ExternalChromiumPageRecord; targetId: string }[]> {
    const popups = (await this.session.readTabs()).flatMap(({ tabId, targetId, url, title }) =>
      targetId !== undefined && targets.has(targetId) && !this.tabs.isTracked(tabId)
        ? [
            {
              targetId,
              page: {
                agentPageId: tabId,
                publicPageId: randomUUID(),
                worktreeId,
                state: { url, title }
              }
            }
          ]
        : []
    )
    for (const { page } of popups) {
      this.tabs.trackPage(page)
    }
    if (popups.length > 0 && worktreeId) {
      this.publishRows(worktreeId)
    }
    return popups
  }
}
