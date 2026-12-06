/** PQBox-max inbox v2. The historical wrapped v1 key is retained for queued shares.
 * The key-file wrap uses the vault's existing non-extractable WebCrypto AES-GCM key
 * (documented aparte/1 compatibility boundary); all new share payloads use PQBox. */
import { kemKeygen, open, seal } from 'pqbox'
import { type Bytes, CorruptError, InvalidInputError, type Rng, UnsupportedFormatError } from '../contracts/crypto.ts'
import type { InboxKeyFile, InboxKeyPair, InboxRecipient } from '../contracts/inbox.ts'
import {
  base32Decode,
  base32Encode,
  base64urlDecode,
  base64urlEncode,
  concat,
  copy,
  equal,
  fromUtf8,
  readU32be,
  u32be,
  utf8,
  zero,
} from '../crypto/bytes.ts'
import { aesGcmDecrypt, aesGcmEncrypt } from '../crypto/keys.ts'
import { paddedSize } from '../crypto/padme.ts'
import * as legacy from './inbox.ts'

const PUBLIC_BYTES = 1671
const SECRET_BYTES = 118
const MAGIC = utf8('APX2')
const WRAP_LABEL = 'aparte/v2/inbox-key'
const ITEM_LABEL = 'aparte/v2/inbox-item'
function context(label: string, ...fields: Uint8Array[]): Bytes {
  return concat(utf8(label), new Uint8Array([0]), ...fields.flatMap((field) => [u32be(field.length), field]))
}
export interface PqKeyFile {
  readonly format: 'aparte/2'
  readonly type: 'inbox-key'
  readonly vault: string
  readonly key: string
  readonly wrap: { readonly iv: string; readonly ct: string }
  /** Original canonical v1 file bytes. Kept so every queued v1 item remains readable. */
  readonly legacy?: string
}
export interface PqPair {
  readonly vaultId: Bytes
  readonly publicKey: Bytes
  readonly secretKey: Bytes
  readonly legacy?: InboxKeyPair
}
type KeyFile = InboxKeyFile | PqKeyFile
type Pair = InboxKeyPair | PqPair
function serialize(file: PqKeyFile): Bytes {
  return utf8(
    JSON.stringify({
      format: file.format,
      type: file.type,
      vault: file.vault,
      key: file.key,
      wrap: { iv: file.wrap.iv, ct: file.wrap.ct },
      ...(file.legacy === undefined ? {} : { legacy: file.legacy }),
    }) + '\n',
  )
}
function field(value: unknown, size: number, b32 = false): Bytes {
  if (typeof value !== 'string') throw new CorruptError('Malformed inbox key field')
  const bytes = b32 ? base32Decode(value) : base64urlDecode(value)
  if (bytes.length !== size) throw new CorruptError('Wrong inbox key field length')
  return bytes
}
export function parseAnyInboxKey(bytes: Uint8Array): KeyFile {
  let value: unknown
  try {
    value = JSON.parse(fromUtf8(bytes))
  } catch {
    throw new CorruptError('Malformed inbox key file')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('format' in value))
    throw new CorruptError('Malformed inbox key file')
  if (value.format === 'aparte/1') return legacy.parseInboxKey(bytes)
  if (value.format !== 'aparte/2') throw new UnsupportedFormatError('Unknown inbox key format')
  const f = value as PqKeyFile
  if (f.type !== 'inbox-key' || !f.wrap) throw new CorruptError('Malformed inbox key file')
  field(f.vault, 16, true)
  field(f.key, PUBLIC_BYTES)
  field(f.wrap.iv, 12)
  field(f.wrap.ct, SECRET_BYTES + 16)
  if (f.legacy !== undefined) {
    if (typeof f.legacy !== 'string') throw new CorruptError('Malformed legacy key file')
    const old = legacy.parseInboxKey(base64urlDecode(f.legacy))
    if (old.vault !== f.vault) throw new CorruptError('Legacy inbox key belongs to another vault')
  }
  if (!equal(serialize(f), bytes)) throw new CorruptError('Non-canonical inbox key')
  return f
}
export function anyRecipient(file: KeyFile): InboxRecipient {
  if (file.format === 'aparte/1') return legacy.recipientOf(file)
  return { vaultId: field(file.vault, 16, true), publicKey: field(file.key, PUBLIC_BYTES) }
}

export async function createPqInboxKey(
  input: { vaultId: Uint8Array; wrapKey: CryptoKey; rng: Rng },
  previous?: { file: Uint8Array; pair: InboxKeyPair },
): Promise<{ file: Bytes; pair: PqPair }> {
  const generated = kemKeygen()
  const pk = copy(generated.publicKey)
  const sk = copy(generated.secretKey)
  generated.secretKey.fill(0)
  try {
    const iv = input.rng.bytes(12)
    if (iv.length !== 12) throw new InvalidInputError('Wrong wrap IV length')
    const ct = await aesGcmEncrypt(
      input.wrapKey,
      iv,
      sk,
      context(WRAP_LABEL, input.vaultId, pk, previous?.file ?? new Uint8Array()),
    )
    const file = serialize({
      format: 'aparte/2',
      type: 'inbox-key',
      vault: base32Encode(input.vaultId),
      key: base64urlEncode(pk),
      wrap: { iv: base64urlEncode(iv), ct: base64urlEncode(ct) },
      ...(previous ? { legacy: base64urlEncode(previous.file) } : {}),
    })
    return {
      file,
      pair: {
        vaultId: copy(input.vaultId),
        publicKey: pk,
        secretKey: copy(sk),
        ...(previous ? { legacy: previous.pair } : {}),
      },
    }
  } finally {
    zero(sk)
  }
}

export async function unwrapPqInboxKey(
  file: PqKeyFile,
  input: { vaultId: Uint8Array; wrapKey: CryptoKey },
): Promise<PqPair> {
  const r = anyRecipient(file)
  if (!equal(r.vaultId, input.vaultId)) throw new CorruptError('Inbox belongs to another vault')
  const sk = await aesGcmDecrypt(
    input.wrapKey,
    field(file.wrap.iv, 12),
    field(file.wrap.ct, SECRET_BYTES + 16),
    context(WRAP_LABEL, r.vaultId, r.publicKey, file.legacy ? base64urlDecode(file.legacy) : new Uint8Array()),
  )
  try {
    const old = file.legacy
      ? await legacy.unwrapInboxKey(legacy.parseInboxKey(base64urlDecode(file.legacy)), input)
      : undefined
    return { ...r, secretKey: copy(sk), ...(old ? { legacy: old } : {}) }
  } finally {
    zero(sk)
  }
}

/** New objects always use a PQBox-max sealed box, with the context inside. */
export function sealPqItem(recipient: InboxRecipient, payload: Uint8Array): Bytes {
  if (recipient.publicKey.length !== PUBLIC_BYTES || recipient.vaultId.length !== 16)
    throw new InvalidInputError('A PQBox inbox key is required')
  if (payload.length > legacy.MAX_ITEM_PAYLOAD) throw new InvalidInputError('Inbox item too large')
  const prefix = context(ITEM_LABEL, recipient.vaultId, recipient.publicKey)
  const plain = new Uint8Array(prefix.length + paddedSize(payload.length))
  plain.set(prefix)
  plain.set(u32be(payload.length), prefix.length)
  plain.set(payload, prefix.length + 4)
  try {
    return concat(MAGIC, seal(recipient.publicKey, plain))
  } finally {
    zero(plain)
  }
}
export async function openAnyItem(pair: Pair, bytes: Uint8Array): Promise<Bytes> {
  if (!equal(bytes.subarray(0, 4), MAGIC)) {
    // Never feed a v2 object into a v1 reader, or try a second suite.
    const old = 'secretKey' in pair ? pair.legacy : pair
    if (!old) throw new CorruptError('No historical inbox key')
    return legacy.openItem(old, bytes)
  }
  if (!('secretKey' in pair)) throw new UnsupportedFormatError('PQBox inbox key required')
  const prefix = context(ITEM_LABEL, pair.vaultId, pair.publicKey)
  let plain: Uint8Array
  try {
    plain = open(pair.secretKey, bytes.subarray(4))
  } catch {
    throw new CorruptError('Inbox ciphertext could not be opened')
  }
  try {
    if (plain.length < prefix.length + 4 || !equal(plain.subarray(0, prefix.length), prefix))
      throw new CorruptError('Wrong inbox context')
    const body = plain.subarray(prefix.length)
    const n = readU32be(body, 0)
    if (n > body.length - 4 || n > legacy.MAX_ITEM_PAYLOAD || body.length !== paddedSize(n))
      throw new CorruptError('Invalid inbox payload size')
    for (let i = 4 + n; i < body.length; i++) if (body[i] !== 0) throw new CorruptError('Invalid inbox padding')
    return copy(body.subarray(4, 4 + n))
  } finally {
    zero(plain)
  }
}
