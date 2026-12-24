/*
 * The vault as one file (`.aparte.zip`): a round with an empty archive, which takes everything this device holds.
 *
 * Invariant: an object goes in only with what it refers to (spec/FORMAT.md section 10.2). A device that lacks a part of
 * a photo therefore leaves out the messages that show it, and the result says how many objects that is: such a file is
 * no whole backup.
 */
import type { Bytes } from '../contracts/crypto.ts'
import type { SyncEngineImpl } from './engine.ts'
import { readStoredVault } from './join.ts'
import type { ZipStore } from './providers/zip.ts'

export interface ExportedArchive {
  readonly bytes: Bytes
  /** Objects in the file. */
  readonly count: number
  /** Objects this device holds that are not in the file. */
  readonly omitted: number
}

/** Fills `archive`, new and empty, with the whole vault. */
export async function exportArchive(
  engine: Pick<SyncEngineImpl, 'addDestination' | 'removeDestination' | 'round'>,
  archive: ZipStore,
): Promise<ExportedArchive> {
  engine.addDestination(archive, 'archive', { transient: true })
  try {
    const { deferred } = await engine.round(archive.id)
    return { bytes: archive.toBytes(), count: archive.size, omitted: deferred }
  } finally {
    engine.removeDestination(archive.id)
  }
}

/** Merges the vault `archive` holds into this one; rejects a file that holds none, such as another app's export. */
export async function importArchive(
  engine: Pick<SyncEngineImpl, 'addDestination' | 'removeDestination' | 'round'>,
  archive: ZipStore,
): Promise<void> {
  await readStoredVault(archive)
  engine.addDestination(archive, 'archive', { transient: true })
  try {
    await engine.round(archive.id)
  } finally {
    engine.removeDestination(archive.id)
  }
}
