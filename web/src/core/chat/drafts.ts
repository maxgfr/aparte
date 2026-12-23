/*
 * What is typed in a chat and not sent yet (its text and its prepared photos), kept across another chat, a lock, a
 * reload or a killed tab. A draft is a `draft` local record of this device (spec/FORMAT.md section 11.3), sealed like
 * every other one: never in plaintext, never in a synced document.
 *
 * Invariants:
 * - Reads and writes run one after the other, in the order they were asked for; of the saves of one chat still waiting,
 *   only the latest is written.
 * - The vault lock is held while anything is waiting, so a lock comes after the last word typed.
 * - A page writes over a record, or removes it, only when it is still the one this page read or wrote. What another tab
 *   has written for the same chat since stays: this page then keeps its draft in a record of its own, and the next
 *   `load` brings the drafts back one after the other.
 * - A draft the device refused to write (no room left) stays in memory: it is what `load` answers, and it is at risk,
 *   until one of its writes succeeds.
 * - A message that waits behind an answer is a draft too: a record of its own, written before the field lets go of the
 *   text and removed once the message is stored on this device, or once the field that got it back has saved it. While
 *   its page lives, no field shows it; after a reload, `load` brings it back before what was typed since, except when
 *   the message it names is on the thread: then it was sent, and the record goes.
 * - A photo is kept as its message part: its bytes are in the encrypted blob store already.
 */
import type { QuestionOutcome } from '../contracts/chat.ts'
import type { LocalStore } from '../contracts/store.ts'
import type { Id, Part } from '../contracts/workspace.ts'
import { fromUtf8, utf8 } from '../crypto/bytes.ts'

type Photo = Extract<Part, { readonly type: 'image' }>

export interface Draft {
  readonly text: string
  readonly photos: readonly Photo[]
}

/** The draft of the chat that has no conversation yet. */
export const NEW_CHAT = 'new'

export const EMPTY_DRAFT: Draft = Object.freeze({ text: '', photos: Object.freeze([]) })

export interface Drafts {
  /** The chat's draft, once every write asked for before is done; rejects when the device cannot read it. */
  load(chat: Id | typeof NEW_CHAT): Promise<Draft>
  /** Keeps `draft` for the chat; an empty one forgets it. Never throws (see `atRisk`). */
  save(chat: Id | typeof NEW_CHAT, draft: Draft): void
  /** Gives back what was taken to be sent and was not, before what the chat's draft has now. */
  giveBack(chat: Id, draft: Draft): void
  /**
   * Keeps a message that waits behind an answer until `question` says what became of it: forgotten when it is stored,
   * given back when it was cancelled. `message` is the id it will have. Resolves once it is written (or refused).
   */
  queue(chat: Id, message: Id, draft: Draft, question: Promise<QuestionOutcome>): Promise<void>
  /** Erases the draft of a chat deleted for good. */
  forget(chat: Id): void
  /** Calls `fn` with what is given back to the chat, instead of storing it; it resolves once the field shows it. */
  onGivenBack(chat: Id | typeof NEW_CHAT, fn: (draft: Draft) => unknown): () => void
  /** The screens are going (a lock): what is given back from now on is stored. */
  detach(): void
  /** Something typed is not stored: still being written, or refused by the device. */
  atRisk(): boolean
  /** Whether the chat's draft could not be written: only this page's memory holds it. */
  refused(chat: Id | typeof NEW_CHAT): boolean
  /** Calls `fn` when `refused` may have changed; returns the unsubscribe function. */
  onRefused(fn: () => void): () => void
  /** Resolves once everything asked for is done. */
  flush(): Promise<void>
  /** The same, for a page that is done: what still waits is no longer its own. */
  close(): Promise<void>
}

/** Tells the pages of this device which of them live. */
export interface Presence {
  /** Marks `page` as living until the function it resolves with is called, or the page is gone. */
  hold(page: string): Promise<() => void>
  living(page: string): Promise<boolean>
}

/** Over the Web Locks API: the browser frees the lock of a page that is closed, reloaded or killed. */
function webPresence(): Presence {
  const locks = typeof navigator === 'undefined' ? undefined : (navigator as Navigator | undefined)?.locks
  const name = (page: string) => `aparte-waiting-${page}`
  return {
    hold: (page) =>
      new Promise((resolve) => {
        const none = () => resolve(() => undefined)
        if (locks === undefined) none()
        else locks.request(name(page), () => new Promise<void>((free) => resolve(free))).catch(none)
      }),
    async living(page) {
      const held = (await locks?.query())?.held ?? []
      return held.some((lock) => lock.name === name(page))
    },
  }
}

const isEmpty = (draft: Draft) => draft.text.trim() === '' && draft.photos.length === 0

/** Two texts one after the other, a blank line between them when both say something. */
export function joinText(first: string, second: string): string {
  if (first.trim() === '') return second
  if (second.trim() === '') return first
  return `${first.trimEnd()}\n\n${second}`
}

/** The draft of the user's own message parts. */
export function draftOf(parts: readonly Part[]): Draft {
  return {
    text: parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n\n'),
    photos: parts.filter((p): p is Photo => p.type === 'image'),
  }
}

function parse(json: string): Draft {
  const value = JSON.parse(json) as { text?: unknown; photos?: unknown } | null
  const photos = Array.isArray(value?.photos) ? (value.photos as unknown[]) : []
  return {
    text: typeof value?.text === 'string' ? value.text : '',
    photos: photos.filter((p): p is Photo => {
      const photo = p as Partial<Photo> | null
      return photo?.type === 'image' && typeof photo.blob === 'string' && typeof photo.mediaType === 'string'
    }),
  }
}

export function createDrafts(deps: {
  readonly store: Pick<LocalStore, 'get' | 'put' | 'delete' | 'list'>
  /** An id of this page alone, for the drafts it keeps next to another page's. */
  readonly page: string
  /** The vault's `holdLock`; refused (it throws) once the vault is locking. */
  readonly holdLock: (reason: string) => () => void
  /** Whether the message `id` is on the thread of `chat`, as this device has it. */
  readonly isMessage: (chat: Id, id: Id) => Promise<boolean>
  readonly presence?: Presence
}): Drafts {
  const { store, presence = webPresence() } = deps
  const recordId = (chat: string) => `chat:${chat}`
  /** The records of the messages that wait, in the order they were sent; the page they wait in ends the id. */
  const queuedPrefix = (chat: string) => `${recordId(chat)}:queued:`
  /** The messages this page has waiting, by record id; `given` once a field shows one again and is to save it. */
  const queued = new Map<string, { readonly chat: string; readonly json: string; given: boolean }>()
  let count = 0
  /** Frees this page's mark, held while it has messages waiting. */
  let living: Promise<() => void> | null = null
  /** Saves waiting for their turn, by chat, with the messages given back that they contain. */
  const waiting = new Map<string, { readonly draft: Draft; readonly given: readonly string[] }>()
  /** The records of each chat this page last read or wrote, by id, as stored then. */
  const known = new Map<string, Map<string, string>>()
  /** What those records say together. */
  const current = new Map<string, string>()
  /** The record this page writes for a chat, once it has written one. */
  const own = new Map<string, string>()
  /** The drafts the device refused, by chat: they are nowhere else. */
  const refused = new Map<string, Draft>()
  const watchers = new Set<() => void>()
  const listeners = new Map<string, (draft: Draft) => unknown>()
  let tail: Promise<unknown> = Promise.resolve()
  let running = 0
  let release: (() => void) | null = null

  /** `draft` is held in memory only, or (null) is no longer. */
  function setRefused(chat: string, draft: Draft | null): void {
    const before = refused.has(chat)
    if (draft === null) refused.delete(chat)
    else refused.set(chat, draft)
    if (before !== refused.has(chat)) for (const fn of [...watchers]) fn()
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    running++
    if (release === null) {
      try {
        release = deps.holdLock('draft-save')
      } catch {
        // Already locking: what is asked for now still runs if the store answers.
      }
    }
    const done = tail.then(task).finally(() => {
      running--
      if (running > 0) return
      const free = release
      release = null
      free?.()
    })
    tail = done.catch(() => undefined)
    return done
  }

  async function readStored(id: string): Promise<string | null> {
    const bytes = await store.get('draft', id)
    return bytes === null ? null : fromUtf8(bytes)
  }

  /** The records of the chat: the messages that waited, the first draft, then those of the pages that found it taken. */
  async function recordsOf(chat: string): Promise<string[]> {
    const first = recordId(chat)
    // A device record that cannot be read stops the listing: the draft of the chat may still be readable.
    const ids = await store.list('draft').catch(() => [first])
    const waited = ids.filter((id) => id.startsWith(queuedPrefix(chat))).sort()
    return [...waited, ...ids.filter((id) => id === first || (id.startsWith(`${first}:`) && !waited.includes(id)))]
  }

  /** Whether a message that waited is no draft now: it waits in another page still, or was sent (its record goes). */
  async function elsewhere(chat: string, id: string, json: string): Promise<boolean> {
    const page = id.slice(id.lastIndexOf(':') + 1)
    if (page !== deps.page && (await presence.living(page).catch(() => false))) return true
    const message = (JSON.parse(json) as { message?: unknown } | null)?.message
    if (typeof message !== 'string' || !(await deps.isMessage(chat, message).catch(() => false))) return false
    await store.delete('draft', id)
    return true
  }

  /** The messages this page has waiting in the chat, as `load` must leave them out. */
  const held = (chat: string) => new Set([...queued].flatMap(([id, q]) => (q.chat === chat && !q.given ? [id] : [])))

  /** The next write of the chat contains these messages: it removes their records. */
  function adopt(chat: string, ids: readonly string[]): void {
    for (const id of ids) {
      const message = queued.get(id)
      if (message === undefined) continue
      queued.delete(id)
      known.set(chat, (known.get(chat) ?? new Map<string, string>()).set(id, message.json))
      // Written even when the field says again what its record does.
      current.delete(chat)
    }
  }

  /** Lets go of this page's mark once none of its messages waits. */
  function rest(): void {
    if (queued.size > 0) return
    void living?.then((free) => free())
    living = null
  }

  /** Removes the records this page knows of the chat, except `kept`, unless another page changed them since. */
  async function dropKnown(chat: string, kept?: string): Promise<void> {
    const records = known.get(chat)
    for (const [id, json] of records ?? []) {
      if (id === kept) continue
      if ((await readStored(id)) === json) await store.delete('draft', id)
      records?.delete(id)
    }
  }

  const serialize = (draft: Draft) => JSON.stringify({ text: draft.text, photos: draft.photos })

  /** The chat's draft, without the records `skip`. */
  async function read(chat: string, skip: ReadonlySet<string>): Promise<Draft> {
    const inMemory = refused.get(chat)
    if (inMemory !== undefined) return inMemory
    const records = new Map<string, string>()
    for (const id of await recordsOf(chat)) {
      if (skip.has(id)) continue
      const json = await readStored(id)
      if (json === null) continue
      if (id.startsWith(queuedPrefix(chat)) && (await elsewhere(chat, id, json))) continue
      records.set(id, json)
      queued.delete(id)
    }
    rest()
    known.set(chat, records)
    const found = [...new Set(records.values())].map(parse)
    const draft: Draft = {
      text: found.reduce((text, d) => joinText(text, d.text), ''),
      photos: found.flatMap((d) => d.photos),
    }
    current.set(chat, serialize(draft))
    return isEmpty(draft) ? EMPTY_DRAFT : draft
  }

  async function write(chat: string, draft: Draft): Promise<void> {
    try {
      const json = serialize(draft)
      if (isEmpty(draft)) {
        await dropKnown(chat)
        current.delete(chat)
      } else if (json !== current.get(chat)) {
        const records = known.get(chat) ?? new Map<string, string>()
        known.set(chat, records)
        let id = own.get(chat) ?? recordId(chat)
        const stored = await readStored(id)
        if (stored !== null && stored !== records.get(id)) id = `${recordId(chat)}:${deps.page}`
        await store.put('draft', id, utf8(json))
        own.set(chat, id)
        records.set(id, json)
        current.set(chat, json)
        // What this page had read of the other records is in the one it just wrote.
        await dropKnown(chat, id).catch(() => undefined)
      }
      setRefused(chat, null)
    } catch {
      setRefused(chat, isEmpty(draft) ? null : draft)
    }
  }

  /** Gives `draft` back to the chat's field, or stores it; `id` is its record when it is a message that waited. */
  function giveBack(chat: Id, draft: Draft, id?: string): void {
    if (isEmpty(draft)) return
    const listener = listeners.get(chat)
    if (listener !== undefined) {
      // The record stays until the field, which shows the text from now on, has saved it.
      const message = id === undefined ? undefined : queued.get(id)
      Promise.resolve(listener(draft)).then(
        () => {
          if (message === undefined) return
          if (listeners.get(chat) === listener) message.given = true
          // The field went before it could save the text.
          else giveBack(chat, draft, id)
        },
        () => undefined,
      )
      return
    }
    void enqueue(async () => {
      const now = await read(chat, held(chat))
      if (id !== undefined) adopt(chat, [id])
      await write(chat, { text: joinText(draft.text, now.text), photos: [...draft.photos, ...now.photos] })
      rest()
    }).catch(() => undefined)
  }

  return {
    load(chat) {
      const skip = held(chat)
      return enqueue(() => read(chat, skip))
    },
    save(chat, draft) {
      const before = waiting.get(chat)
      const given = [...queued].flatMap(([id, q]) => (q.chat === chat && q.given ? [id] : []))
      waiting.set(chat, { draft, given: [...(before?.given ?? []), ...given] })
      if (before !== undefined) return
      void enqueue(async () => {
        const latest = waiting.get(chat)
        waiting.delete(chat)
        adopt(chat, latest?.given ?? [])
        await write(chat, latest?.draft ?? EMPTY_DRAFT)
        rest()
      })
    },
    giveBack: (chat, draft) => giveBack(chat, draft),
    async queue(chat, message, draft, question) {
      if (isEmpty(draft)) return
      const order = `${String(Date.now()).padStart(15, '0')}-${String(++count).padStart(6, '0')}`
      const id = `${queuedPrefix(chat)}${order}:${deps.page}`
      const json = JSON.stringify({ text: draft.text, photos: draft.photos, message })
      queued.set(id, { chat, json, given: false })
      const written = enqueue(async () => {
        if (!queued.has(id)) return
        living ??= presence.hold(deps.page)
        await living
        await store.put('draft', id, utf8(json))
      }).catch(() => undefined)
      void question.then((outcome) => {
        // Forgotten meanwhile, with its chat; or, unsaved, kept until a later session finds the message on the thread.
        if (!queued.has(id) || outcome === 'unsaved') return
        if (outcome === 'cancelled') {
          giveBack(chat, draft, id)
          return
        }
        void enqueue(async () => {
          queued.delete(id)
          rest()
          await store.delete('draft', id)
        }).catch(() => undefined)
      })
      await written
    },
    forget(chat) {
      waiting.delete(chat)
      for (const [id, q] of queued) if (q.chat === chat) queued.delete(id)
      rest()
      void enqueue(async () => {
        setRefused(chat, null)
        for (const id of await recordsOf(chat)) await store.delete('draft', id)
      }).catch(() => undefined)
    },
    onGivenBack(chat, fn) {
      listeners.set(chat, fn)
      return () => {
        if (listeners.get(chat) === fn) listeners.delete(chat)
      }
    },
    detach: () => listeners.clear(),
    refused: (chat) => refused.has(chat),
    onRefused(fn) {
      watchers.add(fn)
      return () => watchers.delete(fn)
    },
    atRisk: () => running > 0 || refused.size > 0,
    async flush() {
      await tail
    },
    async close() {
      await tail
      queued.clear()
      rest()
    },
  }
}
