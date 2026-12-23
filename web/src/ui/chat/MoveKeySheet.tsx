import { useState } from 'react'
import { useToast } from '../../app/toast.tsx'
import { useT } from '../../i18n/react.tsx'
import { Button } from '../components/Button.tsx'
import { Sheet } from '../components/Sheet.tsx'
import styles from './Chat.module.css'

/*
 * A provider or an MCP server gets an address on another origin while this device holds a key or a token for it: that
 * secret was entered for the first address, so it follows only when the user says so. Closing the question changes
 * nothing.
 */

/** The origin of an address, or the text itself when it is not one. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return url
  }
}

export function MoveKeySheet({
  from,
  to,
  onClose,
  onRemove,
  onSave,
}: {
  /** The origin the secret was entered for. */
  readonly from: string
  /** The origin it would go to; null while there is nothing to ask. */
  readonly to: string | null
  readonly onClose: () => void
  /** Erases the secret from this device. */
  readonly onRemove: () => Promise<void>
  /** Saves the new address. */
  readonly onSave: () => void
}) {
  const t = useT()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  return (
    <Sheet open={to !== null} title={t('chat.keyMoveTitle')} onClose={onClose}>
      <div className={styles.actionsSheet}>
        <p className={styles.keyMoveBody}>{t('chat.keyMoveBody', { from, to: to ?? '' })}</p>
        <div className={styles.sheetActions}>
          <Button
            variant="primary"
            loading={busy}
            onClick={async () => {
              setBusy(true)
              try {
                await onRemove()
                onSave()
                onClose()
              } catch {
                toast(t('chat.providerKeyNotRemoved'))
              } finally {
                setBusy(false)
              }
            }}
          >
            {t('chat.keyMoveRemove')}
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              onSave()
              onClose()
            }}
          >
            {t('chat.keyMoveKeep')}
          </Button>
        </div>
      </div>
    </Sheet>
  )
}
