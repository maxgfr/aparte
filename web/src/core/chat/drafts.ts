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
 * - A photo is kept as its message part: its bytes are in the encrypted blob store already.
 */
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
  /** Erases the draft of a chat deleted for good. */
  forget(chat: Id): void
  /** Calls `fn` with what is given back to the chat, instead of storing it. */
  onGivenBack(chat: Id | typeof NEW_CHAT, fn: (draft: Draft) => void): () => void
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
}): Drafts {
  const { store } = deps
  const recordId = (chat: string) => `chat:${chat}`
  /** Saves waiting for their turn, by chat. */
  const waiting = new Map<string, Draft>()
  /** The records of each chat this page last read or wrote, by id, as stored then. */
  const known = new Map<string, Map<string, string>>()
  /** What those records say together. */
  const current = new Map<string, string>()
  /** The record this page writes for a chat, once it has written one. */
  const own = new Map<string, string>()
  /** The drafts the device refused, by chat: they are nowhere else. */
  const refused = new Map<string, Draft>()
  const watchers = new Set<() => void>()
  const listeners = new Map<string, (draft: Draft) => void>()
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

  /** The records of the chat: the first one, then those of the pages that found it taken. */
  async function recordsOf(chat: string): Promise<string[]> {
    const first = recordId(chat)
    // A device record that cannot be read stops the listing: the draft of the chat may still be readable.
    const ids = await store.list('draft').catch(() => [first])
    return ids.filter((id) => id === first || id.startsWith(`${first}:`))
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

  async function read(chat: string): Promise<Draft> {
    const held = refused.get(chat)
    if (held !== undefined) return held
    const records = new Map<string, string>()
    for (const id of await recordsOf(chat)) {
      const json = await readStored(id)
      if (json !== null) records.set(id, json)
    }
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

  return {
    load: (chat) => enqueue(() => read(chat)),
    save(chat, draft) {
      const queued = waiting.has(chat)
      waiting.set(chat, draft)
      if (queued) return
      void enqueue(() => {
        const latest = waiting.get(chat) ?? EMPTY_DRAFT
        waiting.delete(chat)
        return write(chat, latest)
      })
    },
    giveBack(chat, draft) {
      if (isEmpty(draft)) return
      const listener = listeners.get(chat)
      if (listener !== undefined) {
        listener(draft)
        return
      }
      void enqueue(async () => {
        const now = await read(chat)
        await write(chat, { text: joinText(draft.text, now.text), photos: [...draft.photos, ...now.photos] })
      }).catch(() => undefined)
    },
    forget(chat) {
      waiting.delete(chat)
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
  }
}
