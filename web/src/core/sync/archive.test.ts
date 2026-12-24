import { describe, expect, test } from 'bun:test'
import { msg } from '../workspace/testkit.ts'
import { exportArchive } from './archive.ts'
import { MemoryBucket } from './providers/memory.ts'
import { readZip, zipStore } from './providers/zip.ts'
import { device, indexJson, newId, noise } from './testkit.ts'

/** Two devices of one vault with a photo; the second one never gets the photo's chunk. */
async function withoutAChunk() {
  const bucket = new MemoryBucket()
  const a = await device(bucket)
  const blob = await a.blobs.put(noise(2048, 3), 'image/jpeg')
  const conv = a.ws.conversations.create({ title: 'Photo' })
  const thread = await a.ws.thread(conv)
  thread.commit(
    msg(newId(), null, 'user', 'look', {
      parts: [{ type: 'image', blob, mediaType: 'image/jpeg', width: 4, height: 3 }],
    }),
  )
  await a.sync()
  const b = await device(bucket, {
    remote: (inner) => ({
      ...inner,
      list: async (prefix) => (await inner.list(prefix)).filter((e) => !e.name.startsWith('b/')),
    }),
  })
  await b.sync()
  return { a, b, blob }
}

describe('the vault as one archive', () => {
  test('holds everything the device does', async () => {
    const { a } = await withoutAChunk()
    const { bytes, count, omitted } = await exportArchive(a.engine, zipStore(new Map(), 'zip:whole'))
    expect(omitted).toBe(0)
    const names = [...(await readZip(bytes)).keys()]
    for (const name of await a.store.objects.names()) expect(names).toContain(name)
    expect(count).toBeGreaterThanOrEqual((await a.store.objects.names()).length)
    expect(a.engine.destinations()).toEqual(['memory'])
  })

  test('says what it leaves out when a part of a photo is not on the device', async () => {
    const { b, blob } = await withoutAChunk()
    expect(await b.blobs.info(blob)).not.toBeNull()
    expect(await b.blobs.get(blob)).toBeNull()
    const { bytes, omitted } = await exportArchive(b.engine, zipStore(new Map(), 'zip:part'))
    const names = new Set((await readZip(bytes)).keys())
    const held = await b.store.objects.names()
    const left = held.filter((name) => !names.has(name))
    // The photo's manifest, and the message that shows it.
    expect(left.length).toBeGreaterThanOrEqual(2)
    expect(omitted).toBe(left.length)
  })

  test('brings a checkpoint to a device that holds only the changes before it', async () => {
    const bucket = new MemoryBucket()
    const a = await device(bucket, { engine: { checkpointEvery: 4 } })
    a.ws.conversations.create({ title: 'c0' })
    await a.sync()
    const behind = await device(bucket)
    await behind.sync()
    for (let i = 1; i < 6; i++) {
      a.ws.conversations.create({ title: `c${i}` })
      await a.sync()
    }
    // A device that starts from the checkpoint never holds the changes the checkpoint covers.
    const joined = await device(bucket)
    await joined.sync()
    const { bytes } = await exportArchive(joined.engine, zipStore(new Map(), 'zip:joined'))

    const archive = zipStore(await readZip(bytes), 'zip:import')
    behind.engine.addDestination(archive, 'archive', { transient: true })
    await behind.engine.round(archive.id)
    expect(await indexJson(behind.ws)).toEqual(await indexJson(a.ws))
    await behind.reload()
    expect(await indexJson(behind.ws)).toEqual(await indexJson(a.ws))
  })
})
