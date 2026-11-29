import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { HOLD_MS } from './motion'


interface HoldToConfirmProps {
  title: string
  message: string
  /** The hold button's label, e.g. "Hold to publish". */
  holdLabel: string
  onConfirm: () => void
  onCancel: () => void
}

/**
 * Lab "Hold to Confirm": a dialog whose confirm button must be held (pointer, Space or Enter) for
 * HOLD_MS. Letting go early rolls the fill back and nothing happens. Escape or Cancel closes it.
 */
export function HoldToConfirm({ title, message, holdLabel, onConfirm, onCancel }: HoldToConfirmProps) {
  const [holding, setHolding] = useState(false)
  const timer = useRef<number | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const textId = useId()

  useEffect(() => {
    cancelRef.current?.focus()
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (timer.current != null) window.clearTimeout(timer.current)
    }
  }, [onCancel])

  function start() {
    if (timer.current != null) return
    setHolding(true)
    timer.current = window.setTimeout(() => {
      timer.current = null
      setHolding(false)
      onConfirm()
    }, HOLD_MS)
  }

  function stop() {
    if (timer.current == null) return
    window.clearTimeout(timer.current)
    timer.current = null
    setHolding(false)
  }

  function onKeyDown(e: KeyboardEvent) {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
      e.preventDefault()
      start()
    }
  }

  function onKeyUp(e: KeyboardEvent) {
    if (e.key === ' ' || e.key === 'Enter') stop()
  }

  return (
    <div className="hold-dialog-backdrop" onClick={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="hold-dialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={textId}>
        <h2 id={titleId}>{title}</h2>
        <p id={textId}>{message}</p>
        <div className="hold-dialog__actions">
          <button ref={cancelRef} type="button" className="button" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={`hold-button${holding ? ' hold-button--holding' : ''}`}
            style={{ ['--hold-ms' as string]: `${HOLD_MS}ms` }}
            onPointerDown={(e) => {
              e.preventDefault()
              start()
            }}
            onPointerUp={stop}
            onPointerLeave={stop}
            onPointerCancel={stop}
            onKeyDown={onKeyDown}
            onKeyUp={onKeyUp}
            onBlur={stop}
            onContextMenu={(e) => e.preventDefault()}
          >
            <span className="hold-button__fill" aria-hidden="true" />
            <span className="hold-button__text">{holdLabel}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
