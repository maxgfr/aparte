import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { Catalog } from '../core/ai/catalog.ts'
import type { Drafts } from '../core/chat/drafts.ts'
import type { BeamEngine, BeamState } from '../core/compare/beam.ts'
import type {
  AdaptersModule,
  CapabilitiesModule,
  ChatAdapter,
  EffortModule,
  ModelDescriptor,
  ProviderConfig,
  ProviderKeys,
  ProviderKind,
} from '../core/contracts/ai.ts'
import type { ChatController, RequestModule, StreamState } from '../core/contracts/chat.ts'
import type { CollectionName, CollectionTypes } from '../core/contracts/extras.ts'
import type { KnowledgeService } from '../core/contracts/knowledge.ts'
import type { ImageTurnState, ImageTurns } from '../core/contracts/media.ts'
import type { RuntimeFetcher } from '../core/contracts/sandbox.ts'
import type { SkillCatalog } from '../core/contracts/skills.ts'
import type { RegisteredTool, ToolApproval, ToolRegistry } from '../core/contracts/tools.ts'
import type { Vault } from '../core/contracts/vault.ts'
import type {
  Conversation,
  ConversationFilter,
  Entity,
  Id,
  KnowledgeBase,
  Message,
  ModelRef,
  Part,
  Settings,
  Thread,
  Workspace,
} from '../core/contracts/workspace.ts'
import type { LocalBlobs } from '../core/media/blobs.ts'
import type { ConversationFile } from '../core/sandbox/tools.ts'
import type { SearchIndex } from '../core/search/search.ts'
import { holdReload } from '../pwa/register.ts'
import { branchOf } from '../ui/chat/view.ts'
import { createMcpHost, type McpHost } from './mcpHost.ts'
import { LOCAL_PRESETS, resolveModelWith } from './providers.tsx'
import { useVault } from './vault.tsx'

/*
 * The chat session of an unlocked vault, for the interface: the workspace (the vault's Yjs documents), the chat
 * controller, the provider keys and the blob store, opened once the vault unlocks and closed when it locks. Screens
 * read them through the hooks below, which re-render on the workspace's own change notifications.
 *
 * Invariants:
 * - A session exists only while the vault is unlocked or locking. On lock, every stream is stopped and committed
 *   (`chat.dispose()`), the search index is dropped, then the workspace closes, the decrypted object URLs are revoked
 *   and the rendered Markdown and large-part caches are dropped; nothing decrypted outlives the lock in this page.
 * - While the workspace has changes the pending queue has not saved, it holds the vault lock (`workspace-save`,
 *   core/workspace/lifecycle.ts), so a lock waits for the write instead of losing it.
 * - The core modules (Yjs, the AI SDK and its providers) load in chunks of their own when the vault first unlocks,
 *   never with the first paint.
 * - The on-device engines (core/ai/local, app/local.ts) are stopped on lock: their workers terminate.
 * - Streams hold the vault lock and the PWA reload (the controller takes both, `chat-stream`), so neither an
 *   auto-lock nor an update cuts an answer.
 * - The MCP client (app/mcpHost.ts) adds the tools of the MCP servers to the same registry while the session is open;
 *   it is disposed with the session, before the workspace closes.
 * - The tool registry holds the built-in tools (web/src/core/tools/builtins.ts), `search_knowledge`
 *   (web/src/core/knowledge/tool.ts) and the sandbox tools (web/src/core/sandbox/tools.ts) for the session only;
 *   approvals that outlive a call are stored encrypted in the workspace (`toolApprovals`). The sandbox's runner frame
 *   is removed on lock, with every run in flight.
 * - The knowledge service (app/knowledge.ts) holds decrypted document indexes for the session only; on lock it drops
 *   them and its document workers terminate.
 * - The `skill` tool (core/skills/tool.ts) and the research tools (app/research.ts) are registered with the others; the
 *   decrypted skill files the catalog caches are dropped on lock.
 * - Image turns (core/media/imageTurn.ts) hold the vault lock and the PWA reload as streams do, and are stopped and
 *   committed on lock like them. Voice (app/voice.ts) is released on lock: a recording is dropped, speech stops and
 *   the speech worker terminates.
 * - What is typed in a chat and not sent is kept encrypted on this device (core/chat/drafts.ts). What an edit screen
 *   holds unsaved stays in memory (`unsaved`) and goes with the lock. While either could be lost, or an answer
 *   streams, closing the page asks first.
 */

/** The core modules a session uses, loaded together after unlock. */
export interface ChatModules {
  readonly capabilities: CapabilitiesModule
  readonly effort: EffortModule
  readonly adapters: AdaptersModule
  readonly request: RequestModule
}

/** Provider keys that tell the interface when they change (there is no other way to observe them). */
export interface ObservableKeys extends ProviderKeys {
  subscribe(fn: () => void): () => void
}

export interface ChatSession {
  readonly workspace: Workspace
  readonly chat: ChatController
  /** Beam and the Arena: several models answering one message (core/compare/beam.ts). */
  readonly beam: BeamEngine
  readonly keys: ObservableKeys
  readonly blobs: LocalBlobs
  /** Full-text search over the conversations, in memory only; dropped on lock. */
  readonly search: SearchIndex
  /** The tools chats may declare (contracts/tools.ts), registered when the session opens. */
  readonly tools: ToolRegistry
  /** The MCP client, loaded once the vault has a server (or a screen asks for it). */
  readonly mcp: McpHost
  /** The knowledge bases' ingestion and search (contracts/knowledge.ts). */
  readonly knowledge: KnowledgeService
  /** The pinned runtimes of the sandboxes (Mermaid for artifacts), fetched and checked on demand. */
  readonly runtimes: RuntimeFetcher
  /** Images a provider generates into a conversation (contracts/media.ts). */
  readonly images: ImageTurns
  /** What is typed in the chats and not sent yet, encrypted on this device. */
  readonly drafts: Drafts
  /** Forms being edited and not saved, by screen (app/unsaved.ts); in memory only, dropped on lock. */
  readonly unsaved: Map<string, unknown>
  /** The installed skills and their files (contracts/skills.ts), decrypted on demand. */
  readonly skills: SkillCatalog
  readonly modules: ChatModules
  /** The bundled model catalog, null until its chunk has loaded (the session opens without waiting for it). */
  readonly catalog: Catalog | null
  /** The model a reference names, or null when its provider or kind is unknown or trashed. */
  resolveModel(ref: ModelRef): ModelDescriptor | null
  /** An object URL for a stored image, or null when this device does not have it; revoked on lock. */
  blobUrl(blob: string, mediaType: string): Promise<string | null>
  /** The part a `ref` part stores (spec/DATA-MODEL.md section 4.3), or null when this device does not have it. */
  refPart(blob: string): Promise<Part | null>
}

type SessionState =
  | { readonly status: 'closed' }
  | { readonly status: 'opening' }
  | { readonly status: 'open'; readonly session: ChatSession }
  | { readonly status: 'failed'; readonly error: unknown }

/** How long a queued message waits behind a cut answer, for a page that is going away to be gone (see `settle`). */
const LEAVING_MS = 2000

const SessionContext = createContext<SessionState>({ status: 'closed' })

function observableKeys(keys: ProviderKeys): ObservableKeys {
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const fn of listeners) fn()
  }
  return {
    get: (id) => keys.get(id),
    list: () => keys.list(),
    async set(id, key) {
      await keys.set(id, key)
      notify()
    },
    async delete(id) {
      await keys.delete(id)
      notify()
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}

/** A file name the sandbox takes: one plain segment, other characters replaced. */
function plainName(name: string): string {
  const cleaned = name
    .replace(/[^\p{L}\p{N} _.,()+=@-]/gu, '_')
    .replace(/^[^\p{L}\p{N}_]+/u, '')
    .replace(/\.\.+/g, '.')
    .slice(0, 128)
  return cleaned === '' ? 'file' : cleaned
}

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/**
 * The files of a conversation's active branch a sandbox run may read: the photos and files of its messages and the
 * files earlier runs returned, by name (a later file of the same name wins). Read from the encrypted blob store on
 * demand.
 */
async function conversationFiles(workspace: Workspace, blobs: LocalBlobs, id: Id): Promise<ConversationFile[]> {
  const thread = await workspace.thread(id)
  const byName = new Map<string, ConversationFile>()
  let photos = 0
  const add = (part: Part) => {
    if (part.type !== 'image' && part.type !== 'file') return
    const name =
      part.type === 'file'
        ? plainName(part.name)
        : plainName(part.name ?? `image-${++photos}.${IMAGE_EXTENSIONS[part.mediaType] ?? 'bin'}`)
    byName.delete(name)
    byName.set(name, {
      name,
      mediaType: part.mediaType,
      size: part.type === 'file' ? part.size : 0,
      read: () => blobs.get(part.blob),
    })
  }
  for (const message of thread.path()) {
    for (const part of message.parts) {
      add(part)
      if (part.type === 'tool-result') for (const inner of part.parts ?? []) add(inner)
    }
  }
  return [...byName.values()]
}

/** Opens the session of an unlocked vault; the returned `close` runs the lock cleanup. */
async function openSession(vault: Vault): Promise<{
  session: ChatSession
  close: () => Promise<void>
  /**
   * Calls `emit` with the session each time its catalog changes (a new object, so readers render again): once the
   * bundled catalog has loaded, then whenever the vault starts or stops asking for every provider. Returns the stop.
   */
  watchCatalog: (emit: (session: ChatSession) => void) => () => void
}> {
  const [
    ws,
    lifecycle,
    searchModule,
    controller,
    keysModule,
    adapters,
    capabilities,
    effort,
    request,
    blobsModule,
    rngModule,
    render,
    registryModule,
    builtinsModule,
    toolFetchModule,
    local,
    streams,
    beamModule,
    knowledgeModule,
    knowledgeToolModule,
    sandboxToolsModule,
    sandboxHost,
    sandboxRuntime,
    imageTurnModule,
    voice,
    skillStore,
    skillToolModule,
    researchModule,
    draftsModule,
  ] = await Promise.all([
    import('../core/workspace/workspace.ts'),
    import('../core/workspace/lifecycle.ts'),
    import('../core/search/search.ts'),
    import('../core/chat/controller.ts'),
    import('../core/ai/keys.ts'),
    import('../core/ai/adapters.ts'),
    import('../core/ai/capabilities.ts'),
    import('../core/ai/effort.ts'),
    import('../core/chat/request.ts'),
    import('../core/media/blobs.ts'),
    import('../core/crypto/rng.ts'),
    import('../ui/render/markdown.ts'),
    import('../core/tools/registry.ts'),
    import('../core/tools/builtins.ts'),
    import('../core/tools/fetch.ts'),
    import('./local.ts'),
    import('../core/sync/streams.ts'),
    import('../core/compare/beam.ts'),
    import('./knowledge.ts'),
    import('../core/knowledge/tool.ts'),
    import('../core/sandbox/tools.ts'),
    import('../sandbox/host.ts'),
    import('../sandbox/runtime.ts'),
    import('../core/media/imageTurn.ts'),
    import('./voice.ts'),
    import('../core/skills/store.ts'),
    import('../core/skills/tool.ts'),
    import('./research.ts'),
    import('../core/chat/drafts.ts'),
  ])
  const store = vault.localStore()
  const subkeys = vault.subkeys()
  const rng = rngModule.cryptoRng()
  const clock = { now: () => Date.now() }
  // What sync brought to this device (the object mirror) is replayed with each document, under its pending queue.
  const workspace = await ws.openWorkspace({
    store,
    subkeys,
    rng,
    clock,
    base: (docId) => streams.mirroredUpdates(store.objects, subkeys, docId),
  })
  const search = searchModule.createSearch({ workspace, onLock: (cleanup) => vault.onLock(cleanup) })
  // The session's own lock cleanup (below) runs first, as it was registered first; this one then finds the search
  // disposed and the workspace closed, which are both idempotent.
  const unbind = lifecycle.bindWorkspaceToVault(vault, workspace, [() => search.dispose()])
  const keys = observableKeys(keysModule.createProviderKeys(store))
  const blobs = blobsModule.createLocalBlobs({ objects: store.objects, records: store, subkeys, rng })
  const modules: ChatModules = { capabilities, effort, adapters, request }
  const adapterCache = new Map<ProviderKind, ChatAdapter>()
  const adapter = (kind: ProviderKind): ChatAdapter => {
    let a = adapterCache.get(kind)
    if (a === undefined) {
      // The on-device kinds run in this browser (core/ai/local); every other kind goes over the network.
      a = local.localAdapter(kind) ?? adapters.createAdapter(kind)
      adapterCache.set(kind, a)
    }
    return a
  }
  // The controller resolves models through the same function: it sees the catalog as soon as it has loaded.
  let catalog: Catalog | null = null
  const resolveModel = (ref: ModelRef) => {
    const model = resolveModelWith(workspace, capabilities, catalog, ref)
    const name = model === null ? null : local.localModelName(model.kind, ref.id)
    return model === null || name === null ? model : { ...model, name }
  }
  const knowledge = knowledgeModule.openKnowledge({ workspace, keys, blobs, clock })
  const tools = registryModule.createToolRegistry()
  for (const tool of builtinsModule.builtinTools({ clock, search, download: toolFetchModule.toolFetch })) {
    await tools.register(tool)
  }
  const mcp = createMcpHost({ workspace, registry: tools, store, rng })
  await tools.register(
    knowledgeToolModule.searchKnowledgeTool({
      knowledge,
      basesOf: (id) => workspace.conversations.get(id)?.knowledge ?? [],
    }),
  )
  const runtimes = sandboxRuntime.createRuntimeFetcher()
  const runner = sandboxHost.createSandboxRunner({ fetcher: runtimes })
  const files = (conversationId: Id) => conversationFiles(workspace, blobs, conversationId)
  for (const tool of sandboxToolsModule.sandboxTools({ runner, files })) await tools.register(tool)
  const skills = skillStore.createSkillCatalog({ workspace, blobs })
  await tools.register(skillToolModule.skillTool(skills))
  for (const tool of researchModule.sessionResearchTools({
    workspace,
    blobs,
    resolveModel,
    pickEffort: request.pickEffort,
  }))
    await tools.register(tool)
  const chat = controller.createChatController({
    workspace,
    holdLock: (reason: string) => vault.holdLock(reason),
    holdReload,
    adapter,
    keys,
    resolveModel,
    blobs,
    rng,
    clock,
    settle: () => new Promise((resolve) => setTimeout(resolve, LEAVING_MS)),
    tools: { registry: tools, approvals: workspace.toolApprovals },
  })
  const beam = beamModule.createBeamEngine({
    workspace,
    holdLock: (reason: string) => vault.holdLock(reason),
    holdReload,
    adapter,
    keys,
    resolveModel,
    blobs,
    rng,
    clock,
    tools: { registry: tools },
  })

  const images = imageTurnModule.createImageTurns({
    workspace,
    blobs,
    holdLock: (reason: string) => vault.holdLock(reason),
    holdReload,
    generate: async (ref, prompt, signal) => {
      const provider = workspace.providers.get(ref.provider)
      if (provider === undefined) throw new Error('Unknown provider')
      const [media, apiKey] = await Promise.all([import('../core/ai/media.ts'), keys.get(provider.id)])
      return media.generateImage({ provider, apiKey, modelId: ref.id, signal }, prompt)
    },
    prepare: async (image) => (await import('../ui/chat/attach.ts')).prepareGenerated(image),
    rng,
    clock,
  })

  const drafts = draftsModule.createDrafts({
    store,
    page: crypto.randomUUID(),
    holdLock: (reason: string) => vault.holdLock(reason),
    isMessage: async (conversation, id) => (await workspace.thread(conversation)).get(id) !== undefined,
  })
  const unsaved = new Map<string, unknown>()

  const urls = new Map<string, Promise<string | null>>()
  const blobUrl = (blob: string, mediaType: string): Promise<string | null> => {
    const key = `${blob}|${mediaType}`
    let url = urls.get(key)
    if (url === undefined) {
      url = blobs
        .get(blob)
        .then((bytes) => (bytes === null ? null : URL.createObjectURL(new Blob([bytes], { type: mediaType }))))
      // A failed read is not cached: the blob may arrive later.
      url.then(
        (u) => {
          if (u === null) urls.delete(key)
        },
        () => urls.delete(key),
      )
      urls.set(key, url)
    }
    return url
  }

  const parts = new Map<string, Promise<Part | null>>()
  const refPart = (blob: string): Promise<Part | null> => {
    let part = parts.get(blob)
    if (part === undefined) {
      part = blobs.get(blob).then((bytes) => {
        if (bytes === null) return null
        const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
        const ok =
          typeof parsed === 'object' && parsed !== null && typeof (parsed as { type?: unknown }).type === 'string'
        return ok ? (parsed as Part) : null
      })
      // A blob that is not here yet is asked for again later.
      part.then(
        (p) => {
          if (p === null) parts.delete(blob)
        },
        () => parts.delete(blob),
      )
      parts.set(blob, part)
    }
    return part
  }

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    drafts.detach()
    try {
      await Promise.all([chat.dispose(), beam.dispose(), images.dispose()])
      // The queued messages the lock cancelled are given back to their chats' drafts.
      await drafts.close()
      await mcp.dispose().catch(() => undefined)
    } finally {
      // The model workers hold the conversation in memory (its prompt, its cache on the GPU): they go with the lock.
      local.releaseLocal()
      knowledge.dispose()
      skills.clear()
      knowledgeModule.releaseKnowledge()
      runner.reset()
      voice.releaseVoice()
      search.dispose()
      unbind()
      workspace.close()
      parts.clear()
      unsaved.clear()
      for (const url of urls.values())
        url.then(
          (u) => u !== null && URL.revokeObjectURL(u),
          () => undefined,
        )
      urls.clear()
      render.clearRenderCache()
    }
  }
  const session: ChatSession = {
    workspace,
    chat,
    beam,
    keys,
    blobs,
    search,
    tools,
    mcp,
    knowledge,
    runtimes,
    images,
    drafts,
    unsaved,
    skills,
    modules,
    catalog,
    resolveModel,
    blobUrl,
    refPart,
  }
  const watchCatalog = (emit: (next: ChatSession) => void) => {
    let watching = true
    let bundled: Catalog | null = null
    let all: Promise<Catalog> | null = null
    let merged: Catalog | null = null
    const catalogs = import('../core/ai/catalog.ts')
    const publish = (next: Catalog) => {
      if (!watching || next === catalog) return
      catalog = next
      emit({ ...session, catalog: next })
    }
    // Every provider is loaded while the setting asks for it, or while a provider of the vault was made from one the
    // bundled catalog does not list (so it keeps its name, its models and its capabilities with the setting off).
    const wantsAll = (m: typeof import('../core/ai/catalog.ts'), base: Catalog) =>
      workspace.settings.get('allProviders') ||
      workspace.providers
        .list()
        .some(
          (p) =>
            p.preset !== undefined &&
            p.preset !== 'custom' &&
            !LOCAL_PRESETS.some((l) => l.id === p.preset) &&
            m.findProvider(base, p.preset) === undefined,
        )
    const refresh = async () => {
      const m = await catalogs
      bundled ??= await m.loadBundledCatalog()
      if (!watching) return
      if (!wantsAll(m, bundled)) {
        publish(bundled)
        return
      }
      all ??= m.loadAllCatalog()
      const extra = await all
      merged ??= m.mergeCatalogs(bundled, extra)
      // The vault may have stopped asking meanwhile; the refresh that saw it already published the bundled catalog.
      if (watching && wantsAll(m, bundled)) publish(merged)
    }
    // Without a catalog, models keep their ids as names and the conservative default capabilities.
    const run = () => {
      refresh().catch(() => {
        all = null
      })
    }
    const offSettings = workspace.subscribe('settings', run)
    const offProviders = workspace.subscribe('providers', run)
    run()
    return () => {
      watching = false
      offSettings()
      offProviders()
    }
  }
  return { session, close, watchCatalog }
}

/** Closing the page now would lose something: an answer or an image being made, a write, or what was typed. */
function wouldLose(session: ChatSession): boolean {
  if (session.chat.streaming().length > 0 || session.images.running().length > 0) return true
  if (session.beam.running() || session.drafts.atRisk() || session.unsaved.size > 0) return true
  try {
    return session.workspace.persistence().unsaved > 0
  } catch {
    // Closed by a lock: nothing is left to save.
    return false
  }
}

/** Opens the chat session whenever the vault is unlocked and closes it on lock. */
export function ChatProvider({ children }: { readonly children: ReactNode }) {
  const { vault, status } = useVault()
  const open = status.state === 'unlocked' || status.state === 'locking'
  const [state, setState] = useState<SessionState>({ status: 'closed' })

  useEffect(() => {
    if (!open) {
      setState({ status: 'closed' })
      return
    }
    let live = true
    let close: (() => Promise<void>) | null = null
    let stopCatalog: (() => void) | null = null
    setState({ status: 'opening' })
    const unregister = vault.onLock(async () => {
      live = false
      stopCatalog?.()
      setState({ status: 'closed' })
      await close?.()
    })
    openSession(vault).then(
      (opened) => {
        close = opened.close
        if (!live) {
          void opened.close()
          return
        }
        setState({ status: 'open', session: opened.session })
        stopCatalog = opened.watchCatalog((session) => {
          if (live) setState({ status: 'open', session })
        })
      },
      (error: unknown) => {
        if (live) setState({ status: 'failed', error })
      },
    )
    return () => {
      live = false
      stopCatalog?.()
      unregister()
      void close?.()
    }
  }, [open, vault])

  // Closing or reloading the page while something would be lost: the browser asks first.
  const session = state.status === 'open' ? state.session : null
  useEffect(() => {
    if (session === null) return
    const warn = (e: BeforeUnloadEvent) => {
      if (wouldLose(session)) e.preventDefault()
    }
    addEventListener('beforeunload', warn)
    return () => removeEventListener('beforeunload', warn)
  }, [session])

  return <SessionContext.Provider value={state}>{children}</SessionContext.Provider>
}

/** The session state: closed (locked or no vault), opening, open or failed. */
export function useSessionState(): SessionState {
  return useContext(SessionContext)
}

/** The open session, or null. */
export function useSession(): ChatSession | null {
  const state = useContext(SessionContext)
  return state.status === 'open' ? state.session : null
}

/**
 * A value read from an external store that notifies changes: re-read only after a notification, so a reader that
 * builds a new array on each call never loops `useSyncExternalStore`.
 */
export function useExternal<T>(subscribe: ((fn: () => void) => () => void) | null, read: () => T): T {
  const cache = useRef<{ version: number; value: T; read: () => T } | null>(null)
  const version = useRef(0)
  const sub = useCallback(
    (fn: () => void) => {
      if (subscribe === null) return () => undefined
      return subscribe(() => {
        version.current++
        fn()
      })
    },
    [subscribe],
  )
  const get = () => {
    const c = cache.current
    if (c !== null && c.version === version.current && c.read === read) return c.value
    const value = read()
    cache.current = { version: version.current, value, read }
    return value
  }
  return useSyncExternalStore(sub, get, get)
}

const EMPTY_CONVERSATIONS: readonly Conversation[] = []

/** Conversations matching `filter`, pinned first then most recent. */
export function useConversations(filter?: ConversationFilter): readonly Conversation[] {
  const session = useSession()
  const ws = session?.workspace ?? null
  const trashed = filter?.trashed
  const archived = filter?.archived
  const folder = filter?.folder
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.subscribe('conversations', fn)), [ws])
  const read = useCallback(() => {
    if (ws === null) return EMPTY_CONVERSATIONS
    const f: { trashed?: boolean; archived?: boolean; folder?: Id | null } = {}
    if (trashed !== undefined) f.trashed = trashed
    if (archived !== undefined) f.archived = archived
    if (folder !== undefined) f.folder = folder
    return ws.conversations.list(f)
  }, [ws, trashed, archived, folder])
  return useExternal(subscribe, read)
}

/** One conversation, or undefined. */
export function useConversation(id: Id | null): Conversation | undefined {
  const session = useSession()
  const ws = session?.workspace ?? null
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.subscribe('conversations', fn)), [ws])
  const read = useCallback(() => (ws === null || id === null ? undefined : ws.conversations.get(id)), [ws, id])
  return useExternal(subscribe, read)
}

export type ThreadState =
  | { readonly status: 'loading' }
  | { readonly status: 'missing' }
  | { readonly status: 'ready'; readonly thread: Thread; readonly path: readonly Message[] }

/** The message tree of a conversation, its shard loaded on first use, and the active branch. */
export function useThread(id: Id | null): ThreadState {
  const session = useSession()
  const ws = session?.workspace ?? null
  const [thread, setThread] = useState<{ id: Id; thread: Thread } | { id: Id; missing: true } | null>(null)
  useEffect(() => {
    if (ws === null || id === null) return
    let live = true
    ws.thread(id).then(
      (t) => live && setThread({ id, thread: t }),
      () => live && setThread({ id, missing: true }),
    )
    return () => {
      live = false
    }
  }, [ws, id])
  const loaded = thread !== null && thread.id === id && 'thread' in thread ? thread.thread : null
  const subscribe = useMemo(
    () => (ws === null || id === null ? null : (fn: () => void) => ws.subscribe({ conversation: id }, fn)),
    [ws, id],
  )
  const read = useCallback(() => (loaded === null ? null : branchOf(loaded)), [loaded])
  const path = useExternal(subscribe, read)
  if (id === null || (thread !== null && thread.id === id && 'missing' in thread)) return { status: 'missing' }
  if (loaded === null || path === null) return { status: 'loading' }
  return { status: 'ready', thread: loaded, path }
}

/**
 * A message's parts with each `ref` part replaced by the part its blob stores (spec/DATA-MODEL.md section 4.3). A part
 * still loading, or whose blob this device does not have, is left out meanwhile.
 */
export function useResolvedParts(parts: readonly Part[]): readonly Part[] {
  const session = useSession()
  const hasRef = parts.some((p) => p.type === 'ref')
  const [resolved, setResolved] = useState<{ from: readonly Part[]; parts: readonly Part[] } | null>(null)
  useEffect(() => {
    if (!hasRef || session === null) return
    let live = true
    void Promise.all(
      parts.map((p) => (p.type === 'ref' ? session.refPart(p.blob).catch(() => null) : Promise.resolve(p))),
    ).then((all) => {
      if (live) setResolved({ from: parts, parts: all.filter((p): p is Part => p !== null) })
    })
    return () => {
      live = false
    }
  }, [hasRef, session, parts])
  if (!hasRef) return parts
  if (resolved !== null && resolved.from === parts) return resolved.parts
  return parts.filter((p) => p.type !== 'ref')
}

/** The response streaming in a conversation, or null; re-renders on every stream change. */
export function useStream(id: Id | null): StreamState | null {
  const session = useSession()
  const chat = session?.chat ?? null
  const subscribe = useMemo(
    () =>
      chat === null || id === null
        ? null
        : (fn: () => void) =>
            chat.subscribe((_event, conv) => {
              if (conv === id) fn()
            }),
    [chat, id],
  )
  const read = useCallback(() => (chat === null || id === null ? null : chat.stream(id)), [chat, id])
  return useExternal(subscribe, read)
}

/** Conversations with a stream running. */
export function useStreaming(): readonly Id[] {
  const session = useSession()
  const chat = session?.chat ?? null
  const subscribe = useMemo(() => (chat === null ? null : (fn: () => void) => chat.subscribe(() => fn())), [chat])
  const read = useCallback(() => (chat === null ? [] : chat.streaming()), [chat])
  return useExternal(subscribe, read)
}

const EMPTY_PROVIDERS: readonly ProviderConfig[] = []

/** Providers that are not trashed, by label. */
export function useProviders(): readonly ProviderConfig[] {
  const session = useSession()
  const ws = session?.workspace ?? null
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.subscribe('providers', fn)), [ws])
  const read = useCallback(() => (ws === null ? EMPTY_PROVIDERS : ws.providers.list()), [ws])
  return useExternal(subscribe, read)
}

/** One synced setting. */
export function useSetting<K extends keyof Settings>(key: K): Settings[K] | null {
  const session = useSession()
  const ws = session?.workspace ?? null
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.subscribe('settings', fn)), [ws])
  const read = useCallback(() => (ws === null ? null : ws.settings.get(key)), [ws, key])
  return useExternal(subscribe, read)
}

/** Provider ids with a key on this device, refreshed when a key changes. */
export function useKeyedProviders(): ReadonlySet<string> | null {
  const session = useSession()
  const keys = session?.keys ?? null
  const [ids, setIds] = useState<ReadonlySet<string> | null>(null)
  useEffect(() => {
    if (keys === null) return
    let live = true
    const load = () =>
      keys.list().then(
        (list) => live && setIds(new Set(list)),
        () => live && setIds(new Set()),
      )
    void load()
    const off = keys.subscribe(() => void load())
    return () => {
      live = false
      off()
    }
  }, [keys])
  return ids
}

const EMPTY_BASES: readonly KnowledgeBase[] = []

/** The knowledge bases (trashed ones on request), by name. */
export function useKnowledgeBases(options?: { readonly trashed?: boolean }): readonly KnowledgeBase[] {
  const session = useSession()
  const ws = session?.workspace ?? null
  const trashed = options?.trashed === true
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.subscribe('knowledge', fn)), [ws])
  const read = useCallback(() => (ws === null ? EMPTY_BASES : ws.knowledge.list({ trashed })), [ws, trashed])
  return useExternal(subscribe, read)
}

/** One knowledge base, or undefined. */
export function useKnowledgeBase(id: Id | null): KnowledgeBase | undefined {
  const session = useSession()
  const ws = session?.workspace ?? null
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.subscribe('knowledge', fn)), [ws])
  const read = useCallback(() => (ws === null || id === null ? undefined : ws.knowledge.get(id)), [ws, id])
  return useExternal(subscribe, read)
}

const EMPTY_TOOLS: readonly RegisteredTool[] = []

/** The tools of the session's registry, by name. */
export function useRegisteredTools(): readonly RegisteredTool[] {
  const session = useSession()
  const registry = session?.tools ?? null
  const subscribe = useMemo(() => (registry === null ? null : (fn: () => void) => registry.subscribe(fn)), [registry])
  const read = useCallback(() => (registry === null ? EMPTY_TOOLS : registry.list()), [registry])
  return useExternal(subscribe, read)
}

const EMPTY_APPROVALS: readonly ToolApproval[] = []

/** The stored tool approvals ("always" and "for this chat"). */
export function useToolApprovals(): readonly ToolApproval[] {
  const session = useSession()
  const ws = session?.workspace ?? null
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.subscribe('toolApprovals', fn)), [ws])
  const read = useCallback(() => (ws === null ? EMPTY_APPROVALS : ws.toolApprovals.list()), [ws])
  return useExternal(subscribe, read)
}

/** Whether the workspace has local changes not yet saved on this device. */
export function usePersistence(): { readonly unsaved: number; readonly blocked: boolean } | null {
  const session = useSession()
  const ws = session?.workspace ?? null
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.onPersistence(fn)), [ws])
  const read = useCallback(() => (ws === null ? null : ws.persistence()), [ws])
  return useExternal(subscribe, read)
}

/** The Beam or Arena comparison of a conversation, or null; re-renders on every stream change. */
export function useBeam(id: Id | null): BeamState | null {
  const session = useSession()
  const beam = session?.beam ?? null
  const subscribe = useMemo(
    () =>
      beam === null || id === null
        ? null
        : (fn: () => void) =>
            beam.subscribe((conv) => {
              if (conv === id) fn()
            }),
    [beam, id],
  )
  const read = useCallback(() => (beam === null || id === null ? null : beam.state(id)), [beam, id])
  return useExternal(subscribe, read)
}

const EMPTY_ENTITIES: readonly Entity<never>[] = []

/** The entities of a collection (contracts/extras.ts), not trashed, oldest first. */
export function useCollection<N extends CollectionName>(name: N): readonly Entity<CollectionTypes[N]>[] {
  const session = useSession()
  const ws = session?.workspace ?? null
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.subscribe(name, fn)), [ws, name])
  const read = useCallback(
    () => (ws === null ? (EMPTY_ENTITIES as readonly Entity<CollectionTypes[N]>[]) : ws.collection(name).list()),
    [ws, name],
  )
  return useExternal(subscribe, read)
}

/** One entity of a collection, or undefined. */
export function useEntity<N extends CollectionName>(name: N, id: Id | null): Entity<CollectionTypes[N]> | undefined {
  const session = useSession()
  const ws = session?.workspace ?? null
  const subscribe = useMemo(() => (ws === null ? null : (fn: () => void) => ws.subscribe(name, fn)), [ws, name])
  const read = useCallback(() => (ws === null || id === null ? undefined : ws.collection(name).get(id)), [ws, name, id])
  return useExternal(subscribe, read)
}

/** The image turn running in a conversation, or null; re-renders when it starts and ends. */
export function useImageTurn(id: Id | null): ImageTurnState | null {
  const session = useSession()
  const images = session?.images ?? null
  const subscribe = useMemo(
    () =>
      images === null || id === null
        ? null
        : (fn: () => void) =>
            images.subscribe((conv) => {
              if (conv === id) fn()
            }),
    [images, id],
  )
  const read = useCallback(() => (images === null || id === null ? null : images.state(id)), [images, id])
  return useExternal(subscribe, read)
}
