import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import type { RuntimeBrowserCommandHost } from '../../../runtime/browser/commands/browser-command-contracts'
import { BrowserError } from '../../../browser/browser-error'
import { normalizeBrowserNavigationUrl } from '../../../../shared/browser/navigation/browser-url'
import type { RuntimeMobileSessionBrowserTab } from '../../../../shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'
import {
  publishSidecarCreatedTab,
  publishSidecarSwitchedTab
} from '../electron/electron-sidecar-session-tabs'
import type {
  AgentBrowserTab,
  ExternalChromiumBrowserSession
} from './external-chromium-browser-session'
import {
  externalChromiumSessionTabs,
  externalChromiumTabInfo,
  updateExternalChromiumPageState,
  updateFromDriverTab,
  type ExternalChromiumPageRecord,
  type ExternalChromiumPageState
} from './external-chromium-tab-projection'
const AgentBrowserCreatedTab = lazyZodSchema(() => z.object({ tabId: z.string().min(1) }))

export class ExternalChromiumTabRegistry {
  private readonly pagesByPublicId = new Map<string, ExternalChromiumPageRecord>()
  private readonly pagesByAgentId = new Map<string, ExternalChromiumPageRecord>()
  private readonly activePageIdByWorktree = new Map<string, string>()
  private initialAgentPageId: string | null = null

  constructor(
    private readonly session: ExternalChromiumBrowserSession,
    private readonly onPageDeleted?: (page: ExternalChromiumPageRecord) => void,
    private readonly onTabSwitched?: () => void,
    private readonly onRowsChanged?: (worktreeId: string) => void
  ) {}

  initialize(agentPageId: string): void {
    this.initialAgentPageId = agentPageId
  }

  sessionTabs(worktreeId: string): RuntimeMobileSessionBrowserTab[] {
    return externalChromiumSessionTabs(
      [...this.pagesByPublicId.values()].filter((page) => page.worktreeId === worktreeId),
      this.activePageIdByWorktree.get(worktreeId)
    )
  }

  updatePageState(page: ExternalChromiumPageRecord, state: ExternalChromiumPageState): void {
    this.publishIf(updateExternalChromiumPageState(page, state), page)
  }

  private updateFromDriver(page: ExternalChromiumPageRecord, tab: AgentBrowserTab): void {
    this.publishIf(updateFromDriverTab(page, tab), page)
  }

  private publishIf(
    changed: boolean,
    { publicPageId, worktreeId }: ExternalChromiumPageRecord
  ): void {
    if (changed && worktreeId && this.pagesByPublicId.has(publicPageId)) {
      this.onRowsChanged?.(worktreeId)
    }
  }

  clear(): void {
    for (const page of this.pagesByPublicId.values()) {
      this.deletePage(page)
    }
    this.pagesByPublicId.clear()
    this.pagesByAgentId.clear()
    this.activePageIdByWorktree.clear()
    this.initialAgentPageId = null
  }

  async createTab(
    host: RuntimeBrowserCommandHost,
    params: Record<string, unknown>,
    caller?: unknown
  ): Promise<unknown> {
    if (typeof params.profileId === 'string' && params.profileId !== 'default') {
      throw new BrowserError(
        'browser_profile_unavailable',
        'Only the default browser profile is available.'
      )
    }
    const worktreeId = await this.resolveWorktreeId(host, params.worktree)
    const requestedPageId =
      typeof params.page === 'string' && params.page.length > 0 ? params.page : undefined
    const existing = requestedPageId ? this.pagesByPublicId.get(requestedPageId) : undefined
    if (existing) {
      if (worktreeId && existing.worktreeId !== worktreeId) {
        throw new BrowserError(
          'browser_tab_not_found',
          `Browser page ${requestedPageId} was not found in this worktree.`
        )
      }
      this.setActivePage(existing)
      return { browserPageId: existing.publicPageId }
    }
    const url = normalizeBrowserNavigationUrl(String(params.url ?? 'about:blank'))
    if (!url) {
      throw new BrowserError(
        'invalid_argument',
        `Unsupported browser URL: ${String(params.url ?? '')}`
      )
    }
    let agentPageId: string
    if (this.initialAgentPageId) {
      agentPageId = this.initialAgentPageId
      this.initialAgentPageId = null
      await this.session.selectPage(agentPageId)
      await this.session.run(['open', url])
    } else {
      agentPageId = AgentBrowserCreatedTab.parse(await this.session.run(['tab', 'new', url])).tabId
      // Creating a tab switches agent-browser's active tab, resetting child-frame scope.
      this.onTabSwitched?.()
    }
    const publicPageId = requestedPageId ?? randomUUID()
    const page = { agentPageId, publicPageId, worktreeId, state: { url } }
    this.trackPage(page)
    this.setActivePage(page)
    if (worktreeId) {
      await publishSidecarCreatedTab(host, worktreeId, publicPageId, params, caller)
    }
    return { browserPageId: publicPageId }
  }

  async listTabs(
    host: RuntimeBrowserCommandHost,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const requestedWorktreeId = await this.resolveWorktreeId(host, params.worktree)
    const tabs = await this.session.readTabs()
    const liveAgentPageIds = new Set(tabs.map((tab) => tab.tabId))
    for (const page of this.pagesByPublicId.values()) {
      if (!liveAgentPageIds.has(page.agentPageId)) {
        this.deletePage(page)
      }
    }
    const visibleTabs = tabs.flatMap((tab) => {
      const page = this.pagesByAgentId.get(tab.tabId)
      if (!page || (requestedWorktreeId && page.worktreeId !== requestedWorktreeId)) {
        return []
      }
      if (tab.active) {
        this.setActivePage(page)
      }
      this.updateFromDriver(page, tab)
      return [{ page, tab }]
    })
    return {
      tabs: visibleTabs.map(({ page, tab }, index) => externalChromiumTabInfo(page, tab, index))
    }
  }

  async describeTab(
    host: RuntimeBrowserCommandHost,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    return this.describePage(await this.resolveTargetPage(host, params))
  }

  async currentTab(
    host: RuntimeBrowserCommandHost,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const worktreeId = await this.resolveWorktreeId(host, params.worktree)
    const page = this.findActivePage(worktreeId)
    if (!page) {
      throw new BrowserError('browser_no_tab', 'No browser tab is active in this worktree.')
    }
    return this.describePage(page)
  }

  async switchTab(
    host: RuntimeBrowserCommandHost,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const worktreeId = await this.resolveWorktreeId(host, params.worktree)
    const pages = [...this.pagesByPublicId.values()].filter(
      (page) => !worktreeId || page.worktreeId === worktreeId
    )
    const page =
      typeof params.page === 'string'
        ? this.pagesByPublicId.get(params.page)
        : typeof params.index === 'number'
          ? pages[params.index]
          : undefined
    if (!page || (worktreeId && page.worktreeId !== worktreeId)) {
      throw new BrowserError('browser_tab_not_found', 'Browser tab was not found in this worktree.')
    }
    if ((await this.session.selectPage(page.agentPageId)).switched) {
      this.onTabSwitched?.()
    }
    this.setActivePage(page)
    if (page.worktreeId) {
      const focus = typeof params.focus === 'boolean' ? params.focus : undefined
      await publishSidecarSwitchedTab(host, page.worktreeId, page.publicPageId, focus)
    }
    return { switched: pages.indexOf(page), browserPageId: page.publicPageId }
  }

  async closeTab(
    host: RuntimeBrowserCommandHost,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const worktreeId = await this.resolveWorktreeId(host, params.worktree)
    const pages = [...this.pagesByPublicId.values()].filter(
      (page) => !worktreeId || page.worktreeId === worktreeId
    )
    const page =
      typeof params.page === 'string'
        ? this.pagesByPublicId.get(params.page)
        : typeof params.index === 'number'
          ? pages[params.index]
          : this.findActivePage(worktreeId)
    if (!page || (worktreeId && page.worktreeId !== worktreeId)) {
      if (typeof params.page === 'string') {
        throw new BrowserError(
          'browser_tab_not_found',
          'Browser tab was not found in this worktree.'
        )
      }
      return { closed: false }
    }
    await this.session.run(['tab', 'close', page.agentPageId])
    this.deletePage(page)
    // Closing a tab can change agent-browser's active tab and reset its child-frame scope.
    this.onTabSwitched?.()
    return { closed: true }
  }

  async resolveTargetPage(
    host: RuntimeBrowserCommandHost,
    params: Record<string, unknown>
  ): Promise<ExternalChromiumPageRecord> {
    const worktreeId = await this.resolveWorktreeId(host, params.worktree)
    const page =
      typeof params.page === 'string'
        ? this.pagesByPublicId.get(params.page)
        : this.findActivePage(worktreeId)
    if (!page || (worktreeId && page.worktreeId !== worktreeId)) {
      throw new BrowserError('browser_no_tab', 'No browser tab is active in this worktree.')
    }
    return page
  }

  async describePage(page: ExternalChromiumPageRecord): Promise<Record<string, unknown>> {
    return this.describePageFromTabs(page, await this.session.readTabs())
  }

  describePageFromTabs(
    page: ExternalChromiumPageRecord,
    tabs: readonly AgentBrowserTab[]
  ): Record<string, unknown> {
    const scopedTabs = tabs.filter(
      (tab) => this.pagesByAgentId.get(tab.tabId)?.worktreeId === page.worktreeId
    )
    const index = scopedTabs.findIndex((tab) => tab.tabId === page.agentPageId)
    if (index === -1) {
      this.deletePage(page)
      throw new BrowserError('browser_tab_closed', 'Browser tab is no longer available.')
    }
    this.updateFromDriver(page, scopedTabs[index])
    return externalChromiumTabInfo(page, scopedTabs[index], index)
  }

  isTracked(agentPageId: string): boolean {
    return this.pagesByAgentId.has(agentPageId)
  }

  trackPage(page: ExternalChromiumPageRecord): void {
    this.pagesByPublicId.set(page.publicPageId, page)
    this.pagesByAgentId.set(page.agentPageId, page)
  }

  private findActivePage(worktreeId?: string): ExternalChromiumPageRecord | undefined {
    const key = worktreeId ?? ''
    const activePageId = this.activePageIdByWorktree.get(key)
    const active = activePageId ? this.pagesByPublicId.get(activePageId) : undefined
    if (active) {
      return active
    }
    return [...this.pagesByPublicId.values()].find(
      (page) => !worktreeId || page.worktreeId === worktreeId
    )
  }

  private setActivePage(page: ExternalChromiumPageRecord): void {
    this.activePageIdByWorktree.set(page.worktreeId ?? '', page.publicPageId)
  }

  private deletePage(page: ExternalChromiumPageRecord): void {
    this.pagesByPublicId.delete(page.publicPageId)
    this.pagesByAgentId.delete(page.agentPageId)
    const key = page.worktreeId ?? ''
    if (this.activePageIdByWorktree.get(key) === page.publicPageId) {
      this.activePageIdByWorktree.delete(key)
    }
    this.onPageDeleted?.(page)
  }

  private async resolveWorktreeId(
    host: RuntimeBrowserCommandHost,
    worktree: unknown
  ): Promise<string | undefined> {
    return typeof worktree === 'string' && worktree
      ? (await host.resolveBrowserWorkspace(worktree)).id
      : undefined
  }
}
