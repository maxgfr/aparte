/*
 * Drafts over the real device store: kept across sessions, written in order and coalesced, never over what another tab
 * keeps, given back before what was typed since, erased with their chat, and in the clear nowhere. A message that waits
 * behind an answer is one of them until it is stored: found again after its page went, never once it was sent.
 */
import { describe, expect, test } from 'bun:test'
import type { QuestionOutcome } from '../contracts/chat.ts'
import type { LocalStore } from '../contracts/store.ts'
import { dbName, openStore } from '../workspace/testkit.ts'
import { createDrafts, type Draft, draftOf, EMPTY_DRAFT, joinText, NEW_CHAT } from './drafts.ts'

const PHOTO = { type: 'image', blob: 'b'.repeat(26), mediaType: 'image/jpeg', width: 4, height: 3 } as const
const draft = (text: string) => ({ text, photos: [] })

let pages = 0

/** The local records as IndexedDB holds them. */
async function rawLocal(name: string): Promise<{ keys: IDBValidKey[]; values: Uint8Array<ArrayBuffer>[] }> {
  const request = <T>(r: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
  const db = await request(indexedDB.open(name))
  const local = db.transaction('local').objectStore('local')
  const [keys, values] = await Promise.all([request(local.getAllKeys()), request(local.getAll())])
  db.close()
  return { keys, values }
}

/** The pages that hold their mark, as the browser knows them. */
const living = new Set<string>()
/** The messages on a thread. */
const sent = new Set<string>()

/** The drafts of one page over the device store; `gone` is its tab closed or reloaded. */
function drafts(store: Pick<LocalStore, 'get' | 'put' | 'delete' | 'list'>) {
  const holds = { taken: 0, released: 0 }
  const page = `page${++pages}`
  const gone = () => living.delete(page)
  const made = createDrafts({
    store,
    page,
    isMessage: async (_chat, id) => sent.has(id),
    presence: {
      hold: async (name) => {
        living.add(name)
        return () => living.delete(name)
      },
      living: async (name) => living.has(name),
    },
    holdLock: () => {
      holds.taken++
      return () => holds.released++
    },
  })
  return { made, holds, page, gone }
}

/** The field of a chat: it loads the draft, shows what is given back first, and saves what it shows. */
async function field(made: ReturnType<typeof createDrafts>, chat: string) {
  let shown: Draft = EMPTY_DRAFT
  const before = (first: Draft) => {
    shown = { text: joinText(first.text, shown.text), photos: [...first.photos, ...shown.photos] }
  }
  const loading = made.load(chat)
  const leave = made.onGivenBack(chat, before)
  before(await loading)
  return {
    leave,
    shown: () => shown,
    set: (next: Draft) => {
      shown = next
    },
    save: () => made.save(chat, shown),
  }
}

/** A store that records its writes and refuses them on demand. */
function watched(store: LocalStore) {
  const writes: string[] = []
  const state = { refuse: false }
  const port: Pick<LocalStore, 'get' | 'put' | 'delete' | 'list'> = {
    list: (purpose) => store.list(purpose),
    get: (purpose, id) => store.get(purpose, id),
    put: async (purpose, id, value) => {
      if (state.refuse) throw new Error('refused')
      writes.push(new TextDecoder().decode(value))
      await store.put(purpose, id, value)
    },
    delete: (purpose, id) => store.delete(purpose, id),
  }
  return { port, writes, state }
}

describe('drafts', () => {
  test('text and photos come back in another session; an emptied draft is gone', async () => {
    const { store } = await openStore(dbName())
    const { made, holds } = drafts(store)
    made.save(NEW_CHAT, { text: 'Half a thought', photos: [PHOTO] })
    expect(made.atRisk()).toBe(true)
    await made.flush()
    expect(made.atRisk()).toBe(false)
    expect(holds.taken).toBeGreaterThan(0)
    expect(holds.released).toBe(holds.taken)

    const next = drafts(store).made
    expect(await next.load(NEW_CHAT)).toEqual({ text: 'Half a thought', photos: [PHOTO] })
    expect(await next.load('another')).toEqual(EMPTY_DRAFT)
    next.save(NEW_CHAT, EMPTY_DRAFT)
    await next.flush()
    expect(await store.get('draft', `chat:${NEW_CHAT}`)).toBeNull()
  })

  test('of the saves waiting, only the latest is written', async () => {
    const { store } = await openStore(dbName())
    const { port, writes } = watched(store)
    const { made } = drafts(port)
    for (const text of ['a', 'ab', 'abc']) made.save('c1', draft(text))
    await made.flush()
    expect(writes.map((w) => JSON.parse(w).text)).toEqual(['abc'])
    expect(await made.load('c1')).toEqual(draft('abc'))
  })

  test('sending here does not erase what another tab typed since in the same chat', async () => {
    const { store } = await openStore(dbName())
    const here = drafts(store).made
    const there = drafts(store).made
    here.save(NEW_CHAT, draft('Sent from here'))
    await here.flush()
    there.save(NEW_CHAT, draft('Typed over there'))
    await there.flush()
    here.save(NEW_CHAT, EMPTY_DRAFT)
    await here.flush()
    expect(await here.load(NEW_CHAT)).toEqual(draft('Typed over there'))
  })

  test('two tabs writing in the same chat keep both drafts', async () => {
    const { store } = await openStore(dbName())
    const here = drafts(store).made
    const there = drafts(store).made
    expect(await here.load(NEW_CHAT)).toEqual(EMPTY_DRAFT)
    expect(await there.load(NEW_CHAT)).toEqual(EMPTY_DRAFT)
    // Both type, one after the other and again.
    for (const step of ['', ' again']) {
      here.save(NEW_CHAT, { text: `From here${step}`, photos: [PHOTO] })
      await here.flush()
      there.save(NEW_CHAT, draft(`From there${step}`))
      await there.flush()
    }
    const next = drafts(store).made
    const both = { text: 'From here again\n\nFrom there again', photos: [PHOTO] }
    expect(await next.load(NEW_CHAT)).toEqual(both)
    expect(await next.load('another')).toEqual(EMPTY_DRAFT)

    // Edited there, they are one draft again; emptied, none is left.
    next.save(NEW_CHAT, { ...both, text: `${both.text}, then edited` })
    await next.flush()
    expect(await store.list('draft')).toHaveLength(1)
    next.save(NEW_CHAT, EMPTY_DRAFT)
    await next.flush()
    expect(await store.list('draft')).toEqual([])
  })

  test('a tab that goes on from the draft it opened leaves alone what the other one writes since', async () => {
    const { store } = await openStore(dbName())
    const here = drafts(store).made
    here.save('c1', draft('Hello'))
    await here.flush()
    const there = drafts(store).made
    expect(await there.load('c1')).toEqual(draft('Hello'))
    here.save('c1', draft('Hello from here'))
    await here.flush()
    there.save('c1', draft('Hello from there'))
    await there.flush()
    expect((await drafts(store).made.load('c1')).text).toBe('Hello from here\n\nHello from there')
    here.forget('c1')
    await here.flush()
    expect(await store.list('draft')).toEqual([])
  })

  test('a message given back goes before what was typed since, or to the field that shows', async () => {
    const { store } = await openStore(dbName())
    const { made } = drafts(store)
    made.save('c1', draft('typed since'))
    made.giveBack('c1', { text: 'not sent', photos: [PHOTO] })
    expect(await made.load('c1')).toEqual({ text: 'not sent\n\ntyped since', photos: [PHOTO] })

    const shown: string[] = []
    const stop = made.onGivenBack('c1', (d) => shown.push(d.text))
    made.giveBack('c1', draft('to the field'))
    expect(shown).toEqual(['to the field'])
    // After a lock took the screens away, it is stored even if the field has not gone yet.
    made.detach()
    made.giveBack('c1', draft('last'))
    stop()
    expect((await made.load('c1')).text).toBe('last\n\nnot sent\n\ntyped since')
    expect(shown).toHaveLength(1)
  })

  test('a message that waits is found again after a reload, before what was typed since, in order', async () => {
    const { store } = await openStore(dbName())
    const { made, gone } = drafts(store)
    const waits = new Promise<QuestionOutcome>(() => undefined)
    await made.queue('c1', 'm1', { text: 'Second', photos: [PHOTO] }, waits)
    await made.queue('c1', 'm2', draft('Third'), waits)
    made.save('c1', draft('and a fourth'))
    // It waits: its own field does not show it, nor does another tab, nor another chat.
    expect(await made.load('c1')).toEqual(draft('and a fourth'))
    expect(await drafts(store).made.load('c1')).toEqual(draft('and a fourth'))
    expect(await drafts(store).made.load('c2')).toEqual(EMPTY_DRAFT)

    gone()
    const next = drafts(store).made
    const all = { text: 'Second\n\nThird\n\nand a fourth', photos: [PHOTO] }
    expect(await next.load('c1')).toEqual(all)
    // Sent from there, nothing of it is left.
    next.save('c1', EMPTY_DRAFT)
    await next.flush()
    expect(await store.list('draft')).toEqual([])
  })

  test('a message that waited is forgotten once it is stored, and only then', async () => {
    const { store } = await openStore(dbName())
    const { made, page, gone } = drafts(store)
    const question = Promise.withResolvers<QuestionOutcome>()
    await made.queue('c1', 'm1', draft('Second'), question.promise)
    expect(await store.list('draft')).toHaveLength(1)
    expect(living.has(page)).toBe(true)
    question.resolve('stored')
    await question.promise
    await made.flush()
    expect(await store.list('draft')).toEqual([])
    expect(living.has(page)).toBe(false)
    gone()
    expect(await drafts(store).made.load('c1')).toEqual(EMPTY_DRAFT)
  })

  test('a message sent just before its page went is no draft', async () => {
    const { store } = await openStore(dbName())
    const { made, gone } = drafts(store)
    await made.queue('c1', 'sent-1', draft('Second'), Promise.resolve('unsaved'))
    made.save('c1', draft('typed since'))
    await made.flush()
    // On the thread, and its record not removed yet.
    sent.add('sent-1')
    gone()
    expect(await drafts(store).made.load('c1')).toEqual(draft('typed since'))
    expect(await store.list('draft')).toHaveLength(1)
  })

  test('messages a Stop cancels go back to the field in order, and are stored until it saves them', async () => {
    const { store } = await openStore(dbName())
    const { made, gone } = drafts(store)
    const shows = await field(made, 'c1')
    const second = Promise.withResolvers<QuestionOutcome>()
    const third = Promise.withResolvers<QuestionOutcome>()
    await made.queue('c1', 'm1', draft('Second'), second.promise)
    await made.queue('c1', 'm2', draft('Third'), third.promise)
    shows.set(draft('typed since'))
    shows.save()
    third.resolve('cancelled')
    second.resolve('cancelled')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(shows.shown()).toEqual(draft('Second\n\nThird\n\ntyped since'))
    await made.flush()
    // Shown and not saved yet: a page closed now still has them.
    expect(await store.list('draft')).toHaveLength(3)

    shows.save()
    await made.flush()
    expect(await store.list('draft')).toHaveLength(1)
    gone()
    expect(await drafts(store).made.load('c1')).toEqual(draft('Second\n\nThird\n\ntyped since'))
  })

  test('a message cancelled with no field to show it, by a lock, joins the stored draft once', async () => {
    const { store } = await openStore(dbName())
    const { made, page } = drafts(store)
    const question = Promise.withResolvers<QuestionOutcome>()
    await made.queue('c1', 'm1', draft('Second'), question.promise)
    made.save('c1', draft('typed since'))
    made.detach()
    question.resolve('cancelled')
    await question.promise
    await made.close()
    expect(living.has(page)).toBe(false)
    expect(await store.list('draft')).toHaveLength(1)
    expect(await drafts(store).made.load('c1')).toEqual(draft('Second\n\ntyped since'))
  })

  test('a field that goes before it could save what it got back leaves it to the next one', async () => {
    const { store } = await openStore(dbName())
    const { made } = drafts(store)
    const question = Promise.withResolvers<QuestionOutcome>()
    await made.queue('c1', 'm1', draft('Second'), question.promise)
    const slow = Promise.withResolvers<void>()
    const leave = made.onGivenBack('c1', () => slow.promise)
    question.resolve('cancelled')
    await question.promise
    leave()
    const next = await field(made, 'c1')
    expect(next.shown()).toEqual(EMPTY_DRAFT)
    slow.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(next.shown()).toEqual(draft('Second'))
    next.save()
    await made.flush()
    expect(await drafts(store).made.load('c1')).toEqual(draft('Second'))
  })

  test('a message that waits is in the clear nowhere, and goes with its chat', async () => {
    const name = dbName()
    const { store } = await openStore(name)
    const { made } = drafts(store)
    const question = Promise.withResolvers<QuestionOutcome>()
    await made.queue('c1', 'm1', draft('A secret plan'), question.promise)
    const { keys, values } = await rawLocal(name)
    expect(values).toHaveLength(1)
    for (const said of [...keys.map(String), new TextDecoder('latin1').decode(values[0])]) {
      expect(said).not.toContain('secret')
      expect(said).not.toContain('chat:')
    }
    made.forget('c1')
    question.resolve('cancelled')
    await question.promise
    await made.flush()
    expect(await store.list('draft')).toEqual([])
  })

  test('forgetting a chat drops its draft and the save still waiting', async () => {
    const { store } = await openStore(dbName())
    const { made } = drafts(store)
    made.save('c1', draft('one'))
    await made.flush()
    made.save('c1', draft('two'))
    made.forget('c1')
    await made.flush()
    expect(await store.get('draft', 'chat:c1')).toBeNull()
  })

  test('a refused write is reported as at risk until one succeeds', async () => {
    const { store } = await openStore(dbName())
    const { port, state } = watched(store)
    const { made } = drafts(port)
    state.refuse = true
    made.save('c1', draft('kept on screen only'))
    await made.flush()
    expect(made.atRisk()).toBe(true)
    state.refuse = false
    made.save('c1', draft('kept'))
    await made.flush()
    expect(made.atRisk()).toBe(false)
  })

  test('a draft the device refused comes back in its chat, still at risk, until it is written', async () => {
    const { store } = await openStore(dbName())
    const { port, state } = watched(store)
    const { made } = drafts(port)
    made.save('c1', draft('first words'))
    await made.flush()
    state.refuse = true
    made.save('c1', draft('first words, and many more'))
    await made.flush()

    // Another chat, then back: the composer saves again what it loads.
    expect(await made.load('c2')).toEqual(EMPTY_DRAFT)
    const back = await made.load('c1')
    expect(back).toEqual(draft('first words, and many more'))
    made.save('c1', back)
    await made.flush()
    expect(made.atRisk()).toBe(true)

    // A message given back joins it.
    made.giveBack('c1', draft('not sent'))
    expect(await made.load('c1')).toEqual(draft('not sent\n\nfirst words, and many more'))

    state.refuse = false
    made.save('c1', await made.load('c1'))
    await made.flush()
    expect(made.atRisk()).toBe(false)
    expect(await drafts(store).made.load('c1')).toEqual(draft('not sent\n\nfirst words, and many more'))
  })

  test('forgetting a chat, or emptying its field, ends the risk of a refused draft', async () => {
    const { store } = await openStore(dbName())
    const { port, state } = watched(store)
    const { made } = drafts(port)
    let told = 0
    const stop = made.onRefused(() => told++)
    state.refuse = true
    made.save('c1', draft('one'))
    made.save('c2', draft('two'))
    await made.flush()
    expect(made.refused('c1')).toBe(true)
    expect(told).toBe(2)
    made.forget('c1')
    made.save('c2', EMPTY_DRAFT)
    await made.flush()
    stop()
    expect(told).toBe(4)
    expect(made.refused('c1')).toBe(false)
    expect(made.atRisk()).toBe(false)
    expect(await made.load('c1')).toEqual(EMPTY_DRAFT)
    expect(await made.load('c2')).toEqual(EMPTY_DRAFT)
  })

  test('a record that is not a draft reads as an empty one', async () => {
    const { store } = await openStore(dbName())
    for (const json of ['null', '[]', '{"text":3,"photos":[{"type":"file"},null]}']) {
      await store.put('draft', 'chat:c1', new TextEncoder().encode(json))
      expect(await drafts(store).made.load('c1')).toEqual(EMPTY_DRAFT)
    }
  })

  test('the user message as a draft, and two texts joined', () => {
    expect(draftOf([PHOTO, { type: 'text', text: 'Look' }])).toEqual({ text: 'Look', photos: [PHOTO] })
    expect(joinText('', 'b')).toBe('b')
    expect(joinText('a', ' ')).toBe('a')
    expect(joinText('a\n', 'b')).toBe('a\n\nb')
  })
})
