import { useId, useState } from 'react'
import { Redirect } from 'wouter'
import { paths } from '../../app/routes.ts'
import { type FoundVault, findVault, type JoinSource, joinFound } from '../../app/sync.tsx'
import { useVault } from '../../app/vault.tsx'
import { AparteError } from '../../core/contracts/crypto.ts'
import { RemoteError } from '../../core/contracts/sync.ts'
import { useT } from '../../i18n/react.tsx'
import { Button } from '../../ui/components/Button.tsx'
import { Segmented } from '../../ui/components/Segmented.tsx'
import { Screen } from '../../ui/shell/Screen.tsx'
import { GitHubForm } from './GitHubForm.tsx'
import { JoinAccess } from './JoinAccess.tsx'
import styles from './Sync.module.css'

/*
 * A device takes the vault another device syncs, from that device's store: it reads the keyslots there (the only
 * plaintext a store holds), then asks for what opens them. Only a vault that opens replaces the `device` vault this
 * device started with, and what that one held: until then nothing changes here. The destination is kept in memory
 * until the vault is unlocked, which stores it encrypted and syncs everything.
 */

export default function Join() {
  const t = useT()
  const vaults = useVault()
  const [source, setSource] = useState<JoinSource['kind']>('github')
  const [found, setFound] = useState<FoundVault | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const fileId = useId()
  // A vault a passphrase protects is never replaced from here.
  if (vaults.status.protection === 'passphrase') return <Redirect to={paths.home} replace />

  const explain = (cause: unknown): string => {
    if (cause instanceof RemoteError && cause.kind === 'not-found') return t('sync.joinNone')
    if (cause instanceof RemoteError && cause.kind === 'incompatible') return t('sync.joinOther')
    if (cause instanceof AparteError) return t('sync.joinOther')
    return t('sync.joinFailed', { message: cause instanceof Error ? cause.message : String(cause) })
  }

  const fromArchive = async (file: File | undefined) => {
    if (!file || busy) return
    setBusy(true)
    setError(null)
    try {
      setFound(await findVault({ kind: 'archive', bytes: new Uint8Array(await file.arrayBuffer()) }))
    } catch (cause) {
      setError(explain(cause))
    } finally {
      setBusy(false)
    }
  }

  if (found !== null) {
    return (
      <Screen title={t('common.appName')} subtitle={t('sync.joinAccess')} back={paths.sync}>
        <div className={styles.stack}>
          <p className={styles.warning}>{t('sync.joinReplaces')}</p>
          <JoinAccess onOpen={(access) => joinFound(vaults, found, access)} />
          <div className={styles.row}>
            <Button variant="secondary" disabled={vaults.joining} onClick={() => setFound(null)}>
              {t('sync.joinOtherSource')}
            </Button>
          </div>
        </div>
      </Screen>
    )
  }

  return (
    <Screen title={t('sync.joinTitle')} subtitle={t('sync.joinLead')} back={paths.sync}>
      <div className={styles.stack}>
        <p className={styles.warning}>{t('sync.joinReplaces')}</p>
        <Segmented
          label={t('sync.joinTitle')}
          hideLabel
          value={source}
          onChange={(v) => {
            setSource(v)
            setError(null)
          }}
          options={[
            { value: 'github', label: t('sync.joinGithub') },
            { value: 'archive', label: t('sync.joinArchive') },
          ]}
        />
        {source === 'github' && (
          <GitHubForm
            submitLabel={t('sync.joinFind')}
            onSubmit={async (input) => {
              try {
                setFound(await findVault({ kind: 'github', config: input }))
                return null
              } catch (cause) {
                return explain(cause)
              }
            }}
          />
        )}
        {source === 'archive' && (
          <div className={styles.form}>
            <label htmlFor={fileId} className={styles.muted}>
              {t('sync.joinArchivePick')}
            </label>
            <input
              id={fileId}
              className={styles.file}
              type="file"
              accept=".aparte,.zip,application/zip"
              disabled={busy}
              onChange={(e) => void fromArchive(e.target.files?.[0])}
            />
            {error && (
              <p className={styles.error} role="alert">
                {error}
              </p>
            )}
          </div>
        )}
      </div>
    </Screen>
  )
}
