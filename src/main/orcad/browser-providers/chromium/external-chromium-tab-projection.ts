import type { RuntimeMobileSessionBrowserTab } from '../../../../shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'
import { buildSidecarSessionTabs } from '../electron/electron-sidecar-session-tabs'
import type { AgentBrowserTab } from './external-chromium-browser-session'

/** What a session tab row shows of a page, as last seen by a command or a viewer's stream. */
export type ExternalChromiumPageState = {
  url?: string
  title?: string
  loading?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
}

export type ExternalChromiumPageRecord = {
  agentPageId: string
  publicPageId: string
  worktreeId?: string
  state?: ExternalChromiumPageState
}

/** False when nothing changed, so a repeated read publishes no tab rows. */
export function updateExternalChromiumPageState(
  page: ExternalChromiumPageRecord,
  next: ExternalChromiumPageState
): boolean {
  const merged = { ...page.state, ...next }
  const changed = (['url', 'title', 'loading', 'canGoBack', 'canGoForward'] as const).some(
    (key) => merged[key] !== page.state?.[key]
  )
  page.state = merged
  return changed
}

// The driver keeps the address Chromium shows until a title arrives, and never learns the title.
function isPlaceholderTitle({ title, url }: AgentBrowserTab): boolean {
  const address = url.replace(/^https?:\/\/(?:www\.)?/, '')
  return title === '' || title === address || title === address.replace(/\/$/, '')
}

/** The driver's view of a page, without undoing a title a viewer's stream already learned. */
export function updateFromDriverTab(
  page: ExternalChromiumPageRecord,
  tab: AgentBrowserTab
): boolean {
  const keepsTitle =
    page.state?.title !== undefined && page.state.url === tab.url && isPlaceholderTitle(tab)
  return updateExternalChromiumPageState(page, {
    url: tab.url,
    ...(keepsTitle ? {} : { title: tab.title })
  })
}

export function externalChromiumSessionTabs(
  pages: Iterable<ExternalChromiumPageRecord>,
  activePageId: string | undefined
): RuntimeMobileSessionBrowserTab[] {
  return buildSidecarSessionTabs(
    [...pages].map(({ publicPageId, state }) => ({
      publicPageId,
      profileId: 'default',
      url: state?.url ?? 'about:blank',
      title: state?.title ?? '',
      loading: state?.loading ?? false,
      canGoBack: state?.canGoBack ?? false,
      canGoForward: state?.canGoForward ?? false
    })),
    activePageId
  )
}

export function externalChromiumTabInfo(
  page: ExternalChromiumPageRecord,
  tab: AgentBrowserTab,
  index: number
): Record<string, unknown> {
  return {
    browserPageId: page.publicPageId,
    index,
    url: tab.url,
    title: page.state?.title ?? tab.title,
    active: tab.active,
    worktreeId: page.worktreeId ?? null,
    profileId: 'default',
    profileLabel: 'Default'
  }
}

export function externalChromiumSnapshotResult(
  page: ExternalChromiumPageRecord,
  data: {
    refs?: Record<string, { name?: string; role?: string }>
    snapshot?: string | Record<string, unknown>
    domFallback?: string
  },
  tab: Record<string, unknown>
): Record<string, unknown> {
  return {
    browserPageId: page.publicPageId,
    snapshot: data.snapshot ?? '',
    ...(data.domFallback ? { domFallback: data.domFallback } : {}),
    refs: Object.entries(data.refs ?? {}).map(([ref, value]) => ({
      ref,
      role: value.role ?? '',
      name: value.name ?? ''
    })),
    url: tab.url,
    title: tab.title
  }
}
