import { useState } from 'react'
import { useSession } from './chat.tsx'

/*
 * The form of an edit screen, kept while the vault is open (the session's `unsaved`): leaving the screen for another
 * one and coming back shows the edits again, still to be saved. In memory only, and gone with a lock.
 */

export interface KeptForm<T> {
  readonly form: T
  readonly set: (next: T) => void
  /** Edits are not saved yet. */
  readonly dirty: boolean
  /** Saved or deleted: nothing is kept any more. Returns what puts the edits back, for a delete that is undone. */
  readonly settle: () => () => void
}

/** The form under `key` as it was left, or `initial()`. */
export function useKeptForm<T>(key: string, initial: () => T): KeptForm<T> {
  const kept = useSession()?.unsaved
  const [form, setForm] = useState<T>(() => (kept?.has(key) ? (kept.get(key) as T) : initial()))
  const [dirty, setDirty] = useState(() => kept?.has(key) === true)
  return {
    form,
    dirty,
    set(next) {
      kept?.set(key, next)
      setForm(next)
      setDirty(true)
    },
    settle() {
      const edits = kept?.has(key) === true ? { form: kept.get(key) } : null
      kept?.delete(key)
      setDirty(false)
      return () => {
        if (edits !== null && kept?.has(key) === false) kept.set(key, edits.form)
      }
    },
  }
}
