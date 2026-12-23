import { ChevronLeft, ChevronRight, Pencil, RefreshCw, Telescope } from 'lucide-react'
import { memo, useEffect, useId, useMemo, useState } from 'react'
import { useConversation, useResolvedParts, useSession } from '../../app/chat.tsx'
import type { ModelDescriptor } from '../../core/contracts/ai.ts'
import type { StreamState, ToolCallState } from '../../core/contracts/chat.ts'
import type { ImageTurnState } from '../../core/contracts/media.ts'
import type { ApprovalDecision } from '../../core/contracts/tools.ts'
import type { Id, Message, Part, Thread } from '../../core/contracts/workspace.ts'
import { citeText } from '../../core/knowledge/citations.ts'
import { artifactOfFence } from '../../core/sandbox/artifacts.ts'
import { formatNumber, formatUsd } from '../../i18n/format.ts'
import type { Key } from '../../i18n/index.ts'
import { useLocale, useT } from '../../i18n/react.tsx'
import { Button } from '../components/Button.tsx'
import { IconButton } from '../components/IconButton.tsx'
import { ContextChip, KnowledgeSources, useKnownPassages } from '../knowledge/Sources.tsx'
import { splitBlocks } from '../render/markdown.ts'
import { CopyButton, Markdown } from '../render/Sanitized.tsx'
import researchStyles from '../research/Research.module.css'
import { ResearchReportPanel, useResearchReport } from '../research/Research.tsx'
import { useDisplayText } from '../roleplay/hooks.ts'
import roleplayStyles from '../roleplay/Roleplay.module.css'
import { SpeakButton } from '../voice/SpeakButton.tsx'
import { ArtifactCard } from './Artifact.tsx'
import styles from './Chat.module.css'
import { useEffortLabel } from './ModelPicker.tsx'
import { isWebSearchCall, SourcesList, ToolCallCard, WebSearchNote } from './Tools.tsx'
import { costOf, type ImagePart, imagesOf, injectedTextOf, isResearchMessage, reasoningOf, textOf } from './view.ts'

/** Marks the element that holds a message's rendered text, apart from its reasoning, notes and controls. */
const CONTENT = { 'data-message-content': '' } as const

/** What a message row can do; absent handlers hide their buttons. */
export interface MessageActions {
  /** Resolves true when the new version was taken (its editor then closes). */
  readonly onEdit?: (messageId: Id, parts: readonly Part[]) => Promise<boolean>
  readonly onRegenerate?: (messageId: Id) => void
  readonly onBranch?: (messageId: Id) => void
  /** Answers the approval a tool call of the current round waits for. */
  readonly onApprove?: (callId: string, decision: ApprovalDecision) => void
  /** A stream runs in this conversation: regenerating and editing wait for it. */
  readonly busy: boolean
}

type CallPart = Extract<Part, { readonly type: 'tool-call' }>
type ResultPart = Extract<Part, { readonly type: 'tool-result' }>
type SourcePart = Extract<Part, { readonly type: 'source' }>
type KnowledgePart = Extract<Part, { readonly type: 'knowledge' }>

const NO_PARTS: readonly Part[] = []
const NO_PASSAGES = new Map()

/**
 * The tool work of an answer, in part order: the provider's web searches, then each call with its result (from the
 * `tool` message that answers it) or its live state, then the sources.
 */
function ToolWork({
  parts,
  results,
  live,
  streaming,
  onApprove,
}: {
  parts: readonly Part[]
  results: readonly Part[]
  live?: readonly ToolCallState[]
  streaming: boolean
  onApprove?: (callId: string, decision: ApprovalDecision) => void
}) {
  const searches = parts.filter(isWebSearchCall)
  const calls = parts.filter((p): p is CallPart => p.type === 'tool-call')
  const sources = parts.filter((p): p is SourcePart => p.type === 'source')
  if (searches.length === 0 && calls.length === 0 && sources.length === 0) return null
  const byId = new Map<string, ResultPart>()
  for (const r of results) if (r.type === 'tool-result' && !byId.has(r.callId)) byId.set(r.callId, r)
  const answered = new Set(
    parts.flatMap((p) => {
      const b = p.type === 'provider' ? (p.block as { type?: unknown; tool_use_id?: unknown } | null) : null
      return b?.type === 'web_search_tool_result' && typeof b.tool_use_id === 'string' ? [b.tool_use_id] : []
    }),
  )
  return (
    <div className={styles.toolWork}>
      {searches.map((p, i) => {
        const id = (p as { block: { id?: unknown } }).block.id
        return (
          <WebSearchNote
            key={typeof id === 'string' ? id : `s${i}`}
            block={(p as { block: unknown }).block}
            live={streaming && !(typeof id === 'string' && answered.has(id))}
          />
        )
      })}
      {calls.map((call) => (
        <ToolCallCard
          key={call.callId}
          call={call}
          result={byId.get(call.callId)}
          live={live?.find((c) => c.callId === call.callId)}
          onApprove={onApprove}
        />
      ))}
      {sources.length > 0 && <SourcesList sources={sources} />}
    </div>
  )
}

/** A stored photo, decrypted into an object URL for as long as the vault stays unlocked. */
function AttachedImage({ part, alt: given }: { part: ImagePart; alt?: string }) {
  const t = useT()
  const session = useSession()
  const [url, setUrl] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    if (session === null) return
    let live = true
    session.blobUrl(part.blob, part.mediaType).then(
      (u) => live && setUrl(u),
      () => live && setUrl(null),
    )
    return () => {
      live = false
    }
  }, [session, part.blob, part.mediaType])
  const alt = given ?? part.name ?? t('chat.photo')
  if (url === null) return <span className={styles.imageMissing}>{t('chat.photoMissing')}</span>
  return (
    <img
      className={styles.image}
      src={url ?? undefined}
      alt={alt}
      width={part.width}
      height={part.height}
      loading="lazy"
      decoding="async"
    />
  )
}

/** `< 2/3 >` between the versions of a message (its siblings in the tree). */
export function BranchNav({
  thread,
  message,
  onBranch,
}: {
  thread: Thread
  message: Message
  onBranch?: (id: Id) => void
}) {
  const t = useT()
  const { messages, index } = thread.siblings(message.id)
  const visible = messages.filter((m) => m.deletedAt === undefined || m.id === message.id)
  const at = visible.findIndex((m) => m.id === message.id)
  if (visible.length < 2 || onBranch === undefined || at < 0 || index < 0) return null
  const go = (to: number) => {
    const target = visible[to]
    if (target !== undefined) onBranch(target.id)
  }
  return (
    <span className={styles.branch}>
      <IconButton icon={ChevronLeft} label={t('chat.branchPrevious')} disabled={at === 0} onClick={() => go(at - 1)} />
      <span className={styles.branchCount} aria-hidden="true">
        {at + 1}/{visible.length}
      </span>
      <span className="sr-only">{t('chat.branchPosition', { index: at + 1, count: visible.length })}</span>
      <IconButton
        icon={ChevronRight}
        label={t('chat.branchNext')}
        disabled={at === visible.length - 1}
        onClick={() => go(at + 1)}
      />
    </span>
  )
}

function UserMessage({ thread, message, actions }: { thread: Thread; message: Message; actions: MessageActions }) {
  const t = useT()
  const id = useId()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const parts = useResolvedParts(message.parts)
  const text = textOf(parts)
  const injected = injectedTextOf(parts)
  const images = imagesOf(parts)
  const context = parts.find((p): p is KnowledgePart => p.type === 'knowledge')
  return (
    <article
      className={styles.userRow}
      aria-label={t('chat.you')}
      data-message=""
      data-role="user"
      data-status={message.status}
    >
      {editing ? (
        <div className={styles.editor}>
          <label htmlFor={id} className="sr-only">
            {t('chat.editLabel')}
          </label>
          <textarea
            id={id}
            className={styles.textarea}
            rows={Math.min(10, Math.max(3, draft.split('\n').length))}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-describedby={`${id}-hint`}
            onKeyDown={(e) => {
              if (e.key !== 'Escape' || e.nativeEvent.isComposing) return
              // Closed, not discarded: Edit shows the text again. Only Cancel drops it.
              e.preventDefault()
              setEditing(false)
            }}
          />
          <p id={`${id}-hint`} className={styles.footnote}>
            {t('chat.editHint')}
          </p>
          <div className={styles.sheetActions}>
            <Button
              variant="primary"
              loading={busy}
              disabled={draft.trim() === '' || draft.trim() === text}
              onClick={async () => {
                if (actions.onEdit === undefined) return
                setBusy(true)
                try {
                  // Photos stay with the new version; only the text changes.
                  const parts: Part[] = [...images, { type: 'text', text: draft.trim() }]
                  if (!(await actions.onEdit(message.id, parts))) return
                  setDraft('')
                  setEditing(false)
                } finally {
                  setBusy(false)
                }
              }}
            >
              {t('chat.editSend')}
            </Button>
            <Button
              variant="plain"
              onClick={() => {
                setDraft('')
                setEditing(false)
              }}
            >
              {t('chat.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className={styles.bubble}>
          {images.length > 0 && (
            <div className={styles.images}>
              {images.map((part) => (
                <AttachedImage key={part.blob} part={part} />
              ))}
            </div>
          )}
          {text !== '' && (
            <p className={styles.userText} data-message-content="">
              {text}
            </p>
          )}
        </div>
      )}
      {!editing && injected !== '' && (
        <details className={roleplayStyles.injected}>
          <summary>{t('roleplay.injectedSummary')}</summary>
          <p className={roleplayStyles.injectedText}>
            <span className="sr-only">{t('roleplay.injectedHint')} </span>
            {injected}
          </p>
        </details>
      )}
      {!editing && context !== undefined && <ContextChip part={context} />}
      {!editing && isResearchMessage(parts) && (
        <p className={researchStyles.chip} data-research-message="">
          <Telescope size={14} strokeWidth={1.75} aria-hidden="true" />
          {t('research.chip')}
        </p>
      )}
      {!editing && (
        <div className={styles.actions}>
          <BranchNav thread={thread} message={message} onBranch={actions.onBranch} />
          {actions.onEdit !== undefined && (
            <IconButton
              icon={Pencil}
              label={t('chat.edit')}
              disabled={actions.busy}
              onClick={() => {
                if (draft.trim() === '') setDraft(text)
                setEditing(true)
              }}
            />
          )}
          {text !== '' && <CopyButton text={text} label={t('chat.copy')} />}
        </div>
      )}
    </article>
  )
}

const ERROR_KEYS: Readonly<Record<string, Extract<Key, `chat.error${string}`>>> = {
  auth: 'chat.errorAuth',
  'auth-or-network': 'chat.errorAuthOrNetwork',
  'rate-limit': 'chat.errorRateLimit',
  overloaded: 'chat.errorOverloaded',
  'context-length': 'chat.errorContext',
  'image-unreadable': 'chat.errorUnknown',
  'invalid-request': 'chat.errorInvalid',
  'not-found': 'chat.errorNotFound',
  server: 'chat.errorServer',
  truncated: 'chat.errorTruncated',
}

/** Why an answer is incomplete or missing, in words; null for a complete one. */
function AnswerNote({ message }: { message: Message }) {
  const t = useT()
  if (message.status === 'refused') {
    const category = message.refusal?.category
    return (
      <div className={styles.note} role="note">
        <p>{category ? t('chat.refusedCategory', { category }) : t('chat.refused')}</p>
        {message.refusal?.explanation && <p className={styles.footnote}>{message.refusal.explanation}</p>}
      </div>
    )
  }
  if (message.status === 'error') {
    const key = ERROR_KEYS[message.error?.code ?? ''] ?? 'chat.errorUnknown'
    return (
      <div className={styles.errorNote} role="note">
        <p>{message.error?.code === 'image-unreadable' ? t('media.imageUnreadable') : t(key)}</p>
        {message.error?.message && (
          <p className={styles.footnote}>{t('chat.errorDetail', { message: message.error.message })}</p>
        )}
      </div>
    )
  }
  if (message.status === 'stopped') return <p className={styles.caption}>{t('chat.stopped')}</p>
  if (message.stop === 'length') return <p className={styles.caption}>{t('chat.truncatedLength')}</p>
  if (message.stop === 'content-filter') return <p className={styles.caption}>{t('chat.contentFilter')}</p>
  return null
}

function UsageLine({ message, model }: { message: Message; model: ModelDescriptor | null }) {
  const t = useT()
  const locale = useLocale()
  const effortLabel = useEffortLabel()
  const [open, setOpen] = useState(false)
  const usage = message.usage
  const cost = costOf(usage, model?.capabilities.cost ?? null)
  const name = model?.name ?? message.model?.id ?? t('chat.modelUnknown')
  const n = (v: number | undefined) => formatNumber(locale, v ?? 0, 0)
  const details: string[] = []
  if (usage !== undefined) {
    details.push(t('chat.usageTokens', { input: n(usage.input), output: n(usage.output) }))
    if ((usage.cacheRead ?? 0) > 0) details.push(t('chat.usageCached', { count: n(usage.cacheRead) }))
    if ((usage.reasoning ?? 0) > 0) details.push(t('chat.usageReasoning', { count: n(usage.reasoning) }))
  }
  if (cost !== null) details.push(t('chat.usageCost', { cost: formatUsd(locale, cost) }))
  if (message.effort !== undefined) details.push(t('chat.effortUsed', { effort: effortLabel(message.effort) }))
  return (
    <p className={styles.usage}>
      <span className={styles.modelId}>{name}</span>
      {details.length > 0 && (
        <>
          {open && <span> · {details.join(' · ')}</span>}
          <button type="button" className={styles.linkButton} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            {open ? t('chat.usageHide') : t('chat.usageDetails')}
          </button>
        </>
      )}
    </p>
  )
}

/**
 * The artifacts of a committed answer (its HTML, SVG and Mermaid fences), as cards beside the rendered text: the text
 * itself stays inert, and each preview lives in its own sandbox frame, made only when the user opens it.
 */
function AnswerArtifacts({ text }: { text: string }) {
  const artifacts = useMemo(() => {
    const seen = new Map<string, number>()
    return splitBlocks(text).flatMap((block) => {
      const artifact = block.kind === 'code' && !block.open ? artifactOfFence(block.lang, block.text) : null
      if (artifact === null) return []
      // The same fence twice is two cards: its source and its rank make the key.
      const n = (seen.get(block.raw) ?? 0) + 1
      seen.set(block.raw, n)
      return [{ key: `${n}:${block.raw}`, artifact }]
    })
  }, [text])
  if (artifacts.length === 0) return null
  return (
    <div className={styles.artifacts}>
      {artifacts.map((a) => (
        <ArtifactCard key={a.key} artifact={a.artifact} />
      ))}
    </div>
  )
}

function Reasoning({ text, live, hidden }: { text: string; live: boolean; hidden: boolean }) {
  const t = useT()
  if (text === '' && !hidden) return null
  return (
    <details className={styles.reasoning}>
      <summary className={styles.reasoningSummary}>{live ? t('chat.thinking') : t('chat.reasoning')}</summary>
      {text === '' ? (
        <p className={styles.footnote}>{t('chat.reasoningHidden')}</p>
      ) : (
        <Markdown source={text} live={live} className={styles.reasoningText} />
      )}
    </details>
  )
}

function AssistantMessage({
  thread,
  message,
  actions,
  live,
}: {
  thread: Thread
  message: Message
  actions: MessageActions
  live?: readonly ToolCallState[]
}) {
  const t = useT()
  const session = useSession()
  const model = message.model === null ? null : (session?.resolveModel(message.model) ?? null)
  const conversation = useConversation(message.conv)
  // A Deep research report: its citation check, recomputed from the branch it ends.
  const research = useResearchReport(thread, message)
  const parts = useResolvedParts(message.parts)
  const hasCalls = message.parts.some((p) => p.type === 'tool-call')
  const toolMessage = hasCalls ? thread.children(message.id).find((m) => m.role === 'tool') : undefined
  const results = useResolvedParts(toolMessage?.parts ?? NO_PARTS)
  // Citations of knowledge passages are kept only when the branch gave the model that passage.
  const known = useKnownPassages(thread, message.id)
  const raw = textOf(parts)
  const cited = useMemo(() => citeText(raw, known), [raw, known])
  const text = cited.text
  // Display regex rules (roleplay) change how the answer reads here, never what is stored, copied or sent.
  const display = useDisplayText(message.conv)
  const shown = display(text)
  const reasoning = reasoningOf(parts)
  const hadReasoning = parts.some((p) => p.type === 'reasoning')
  const images = imagesOf(parts)
  const modelName = model?.name ?? message.model?.id ?? t('chat.modelUnknown')
  return (
    <article
      className={styles.answerRow}
      aria-label={modelName}
      data-message=""
      data-role="assistant"
      data-status={message.status}
    >
      <Reasoning text={reasoning} live={false} hidden={hadReasoning && reasoning === ''} />
      {images.length > 0 && (
        <div className={styles.images} data-generated="">
          {images.map((part) => (
            <AttachedImage key={part.blob} part={part} alt={t('media.imageAlt', { model: modelName })} />
          ))}
        </div>
      )}
      {shown !== '' && <Markdown source={shown} className={styles.answerContent} data={CONTENT} />}
      {shown !== '' && <AnswerArtifacts text={shown} />}
      <ToolWork parts={parts} results={results} live={live} streaming={false} onApprove={actions.onApprove} />
      <KnowledgeSources sources={cited.sources} />
      {research !== null && (
        <ResearchReportPanel
          result={research}
          title={conversation?.title || t('chat.untitled')}
          modelName={model?.name ?? message.model?.id ?? t('chat.modelUnknown')}
        />
      )}
      <AnswerNote message={message} />
      <div className={styles.answerFooter}>
        <UsageLine message={message} model={model} />
        <div className={styles.actions}>
          <BranchNav thread={thread} message={message} onBranch={actions.onBranch} />
          {text !== '' && <CopyButton text={text} label={t('chat.copy')} />}
          {text !== '' && <SpeakButton text={text} />}
          {actions.onRegenerate !== undefined && images.length === 0 && (
            <IconButton
              icon={RefreshCw}
              label={t('chat.regenerate')}
              disabled={actions.busy}
              onClick={() => actions.onRegenerate?.(message.id)}
            />
          )}
        </div>
      </div>
    </article>
  )
}

function SystemNotice({ message }: { message: Message }) {
  const t = useT()
  const text = textOf(useResolvedParts(message.parts))
  return (
    <details className={styles.systemNotice} data-message="" data-role="system" data-status={message.status}>
      <summary>{t('chat.systemNotice')}</summary>
      <p className={styles.systemText} data-message-content="">
        {text === '' ? t('chat.systemEmpty') : text}
      </p>
    </details>
  )
}

/**
 * One committed message of the thread. Memoised: a committed message never changes, so it renders again only when
 * the tree grows (`treeSize`, for its `< 2/3 >` count) or the available actions change.
 */
export const MessageRow = memo(function MessageRow({
  thread,
  message,
  actions,
  live,
}: {
  thread: Thread
  message: Message
  actions: MessageActions
  treeSize: number
  /** The live state of this answer's tool calls while their round runs. */
  live?: readonly ToolCallState[]
}) {
  if (message.role === 'user') return <UserMessage thread={thread} message={message} actions={actions} />
  if (message.role === 'assistant')
    return <AssistantMessage thread={thread} message={message} actions={actions} live={live} />
  if (message.role === 'system') return <SystemNotice message={message} />
  // A `tool` message holds the results of the answer before it, which shows them in its tool cards.
  return null
})

/** The answer streaming in memory: text as it arrives, no typewriter effect, a polite status line. */
export function StreamingAnswer({ stream }: { stream: StreamState }) {
  const t = useT()
  const session = useSession()
  const model = session?.resolveModel(stream.model) ?? null
  // Citations are numbered once the answer is committed; meanwhile their markers are not shown.
  const text = citeText(textOf(stream.parts), NO_PASSAGES).text
  const reasoning = reasoningOf(stream.parts)
  const thinking = text === ''
  return (
    <article
      className={styles.answerRow}
      aria-busy="true"
      aria-label={model?.name ?? stream.model.id}
      data-message=""
      data-role="assistant"
      data-status="streaming"
    >
      <Reasoning text={reasoning} live={thinking} hidden={false} />
      {text !== '' && <Markdown source={text} live className={styles.answerContent} data={CONTENT} />}
      <ToolWork parts={stream.parts} results={NO_PARTS} streaming />
      <p className={styles.caption} role="status" aria-live="polite">
        {thinking ? t('chat.thinking') : t('chat.writing')}
      </p>
    </article>
  )
}

/** An image being created: a status line where the answer will be. */
export function ImageTurnRow({ turn }: { turn: ImageTurnState }) {
  const t = useT()
  const session = useSession()
  const model = session?.resolveModel(turn.model) ?? null
  return (
    <article
      className={styles.answerRow}
      aria-busy="true"
      aria-label={model?.name ?? turn.model.id}
      data-message=""
      data-role="assistant"
      data-status="streaming"
    >
      <p className={styles.caption} role="status" aria-live="polite">
        {t('media.imageCreating')}
      </p>
    </article>
  )
}
