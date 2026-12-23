import { type FormEvent, useEffect, useId, useState } from 'react'
import type { JoinAccess as Access } from '../../app/vault.tsx'
import type { Key } from '../../i18n/index.ts'
import { useT } from '../../i18n/react.tsx'
import { Button } from '../../ui/components/Button.tsx'
import { Field } from '../../ui/components/Field.tsx'
import { errorCode, nextPaint } from '../Protect/busy.ts'
import { PassphraseChooser } from '../Protect/PassphraseChooser.tsx'
import styles from './Sync.module.css'

type Message = Extract<Key, `vault.${string}`>
type Problem = { readonly field: 'passphrase' | 'secretKey' | 'recoveryKey'; readonly message: Message }

const problemOf = (cause: unknown, kind: Access['kind']): Problem => {
  const code = errorCode(cause)
  if (kind === 'recovery') {
    if (code === 'wrong-secret') return { field: 'recoveryKey', message: 'vault.wrongRecoveryKey' }
    if (code === 'invalid-input') return { field: 'recoveryKey', message: 'vault.badRecoveryKey' }
    return { field: 'recoveryKey', message: 'vault.recoverFailed' }
  }
  if (code === 'wrong-secret') return { field: 'passphrase', message: 'vault.wrongWithSecretKey' }
  if (code === 'invalid-input') return { field: 'secretKey', message: 'vault.badSecretKey' }
  return { field: 'passphrase', message: 'vault.unlockFailed' }
}

/**
 * What opens the vault found in a store, asked before it replaces the one on this device: its passphrase and Secret
 * Key, or its recovery key with a new passphrase. `onOpen` rejects when they do not open it; what was typed stays.
 */
export function JoinAccess({ onOpen }: { readonly onOpen: (access: Access) => Promise<void> }) {
  const t = useT()
  const [kind, setKind] = useState<Access['kind']>('passphrase')
  const [passphrase, setPassphrase] = useState('')
  const [secretKey, setSecretKey] = useState('')
  // A device that joins a vault keeps its Secret Key by default, as one that created it does.
  const [remember, setRemember] = useState(true)
  const [recoveryKey, setRecoveryKey] = useState('')
  const [next, setNext] = useState<string | null>(null)
  const [problem, setProblem] = useState<Problem | null>(null)
  const [busy, setBusy] = useState(false)
  const id = useId()
  const idOf = (field: Problem['field']) => `${id}-${field}`
  const first = idOf(kind === 'recovery' ? 'recoveryKey' : 'passphrase')
  const error = (field: Problem['field']) => (problem?.field === field ? t(problem.message) : undefined)

  useEffect(() => {
    document.getElementById(first)?.focus()
  }, [first])

  const fail = (p: Problem) => {
    setProblem(p)
    setBusy(false)
    requestAnimationFrame(() => {
      const el = document.getElementById(idOf(p.field))
      if (el instanceof HTMLInputElement) el.focus()
    })
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || (kind === 'recovery' && next === null)) return
    if (kind === 'recovery' && recoveryKey.trim() === '') {
      return fail({ field: 'recoveryKey', message: 'vault.emptyRecoveryKey' })
    }
    if (kind === 'passphrase' && passphrase === '') {
      return fail({ field: 'passphrase', message: 'vault.emptyPassphrase' })
    }
    setBusy(true)
    setProblem(null)
    await nextPaint()
    try {
      await onOpen(
        kind === 'recovery'
          ? { kind, recoveryKey, next: next ?? '' }
          : { kind, passphrase, secretKey, rememberSecretKey: remember },
      )
    } catch (cause) {
      fail(problemOf(cause, kind))
    }
  }

  return (
    <form className={styles.form} noValidate onSubmit={(e) => void submit(e)}>
      {kind === 'passphrase' ? (
        <>
          <Field
            id={idOf('passphrase')}
            label={t('vault.passphraseLabel')}
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            error={error('passphrase')}
            autoComplete="current-password"
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            enterKeyHint="next"
            readOnly={busy}
          />
          <Field
            id={idOf('secretKey')}
            label={t('vault.secretKeyLabel')}
            hint={t('vault.secretKeyHint')}
            value={secretKey}
            onChange={(e) => setSecretKey(e.target.value)}
            error={error('secretKey')}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="characters"
            autoCorrect="off"
            enterKeyHint="go"
            readOnly={busy}
          />
          <label className={styles.check}>
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} disabled={busy} />
            {t('sync.rememberSecretKey')}
          </label>
        </>
      ) : (
        <>
          <p className={styles.muted}>{t('vault.recoverLead')}</p>
          <Field
            id={idOf('recoveryKey')}
            label={t('vault.recoveryKeyLabel')}
            hint={t('vault.recoveryKeyHint')}
            value={recoveryKey}
            onChange={(e) => setRecoveryKey(e.target.value)}
            error={error('recoveryKey')}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="characters"
            autoCorrect="off"
            readOnly={busy}
          />
          <PassphraseChooser label={t('vault.newPassphraseLabel')} onChange={setNext} disabled={busy} />
        </>
      )}
      <Button type="submit" variant="primary" loading={busy} disabled={kind === 'recovery' && next === null}>
        {busy ? t('vault.unlocking') : t(kind === 'recovery' ? 'vault.recover' : 'vault.unlock')}
      </Button>
      <Button
        variant="plain"
        disabled={busy}
        onClick={() => {
          setKind(kind === 'recovery' ? 'passphrase' : 'recovery')
          setProblem(null)
        }}
      >
        {t(kind === 'recovery' ? 'vault.backToUnlock' : 'vault.forgot')}
      </Button>
    </form>
  )
}
