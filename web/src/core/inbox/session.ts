/*
 * The unlocked page's side of the share inbox: it makes sure this device has an inbox key for the open vault (so the
 * service worker can seal shares while the vault is locked), and opens what the worker stored. An item that does not
 * open (sealed to a key of another vault, or to a key a page of the shared origin planted) is deleted and counted as
 * lost: it was never readable here.
 */
import type { Rng, Subkeys } from '../contracts/crypto.ts'
import { UnsupportedFormatError } from '../contracts/crypto.ts'
import type { InboxStore, SharedContent } from '../contracts/inbox.ts'
import { base32Encode } from '../crypto/bytes.ts'
import { localKey } from '../crypto/keys.ts'
import { decodeShare, INBOX_WRAP_NAME, unwrapInboxKey } from './inbox.ts'
import { createPqInboxKey, openAnyItem, type PqPair, parseAnyInboxKey, unwrapPqInboxKey } from './pq-inbox.ts'

/** A share that opened, under its item id. */
export interface OpenedShare {
  readonly id: string
  readonly content: SharedContent
}

export interface InboxSession {
  /** Opens every waiting item; those that do not open are deleted and counted in `lost`. */
  read(): Promise<{ readonly shares: readonly OpenedShare[]; readonly lost: number }>
  /** Deletes an item once the user took it into a chat or discarded it. */
  remove(id: string): Promise<void>
  /** Drops the private key reference (on lock). */
  dispose(): void
}

/**
 * The inbox key of this vault: the stored one when it unwraps and matches, else a new one written in its place (a
 * new vault on this device, a file a sibling page rewrote, the first unlock after an update).
 */
export async function ensureInboxKey(store: InboxStore, subkeys: Subkeys, rng: Rng): Promise<PqPair> {
  const wrapKey = await localKey(subkeys, INBOX_WRAP_NAME)
  for (let attempt = 0; attempt < 4; attempt++) {
    const stored = await store.keyFile()
    let previous: { file: Uint8Array; pair: Awaited<ReturnType<typeof unwrapInboxKey>> } | undefined
    if (stored !== null) {
      let file: ReturnType<typeof parseAnyInboxKey> | undefined
      try {
        file = parseAnyInboxKey(stored)
      } catch (error) {
        if (error instanceof UnsupportedFormatError) throw error
        // An unreadable non-canonical file is not a valid key.
      }
      if (file && file.vault === base32Encode(subkeys.vaultId)) {
        if (file.format === 'aparte/2') return await unwrapPqInboxKey(file, { vaultId: subkeys.vaultId, wrapKey })
        previous = { file: stored, pair: await unwrapInboxKey(file, { vaultId: subkeys.vaultId, wrapKey }) }
      }
    }
    // Keep the old file until the replacement is durably committed. An update
    // by another tab wins; read and unwrap that winner rather than rotate it.
    const created = await createPqInboxKey({ vaultId: subkeys.vaultId, wrapKey, rng }, previous)
    try {
      if (await store.replaceKeyFile(stored, created.file)) return created.pair
    } catch (error) {
      created.pair.secretKey.fill(0)
      throw error
    }
    created.pair.secretKey.fill(0)
  }
  throw new Error('The inbox key changed repeatedly, unlock again')
}

export async function openInboxSession(input: {
  readonly store: InboxStore
  readonly subkeys: Subkeys
  readonly rng: Rng
}): Promise<InboxSession> {
  const { store } = input
  let pair: PqPair | null = await ensureInboxKey(store, input.subkeys, input.rng)
  return {
    async read() {
      const key = pair
      if (key === null) throw new Error('The inbox session is closed')
      const shares: OpenedShare[] = []
      let lost = 0
      for (const item of await store.items()) {
        try {
          shares.push({ id: item.id, content: decodeShare(await openAnyItem(key, item.bytes)) })
        } catch {
          lost++
          await store.deleteItem(item.id)
        }
      }
      return { shares, lost }
    },
    remove: (id) => store.deleteItem(id),
    dispose() {
      pair?.secretKey.fill(0)
      pair = null
    },
  }
}
