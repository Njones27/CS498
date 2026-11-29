import { useId, useState, type ChangeEvent, type DragEvent, type PointerEvent } from 'react'
import { shouldAnimate } from './motion'

interface MagneticDropZoneProps {
  /** The field's name, also the file input's accessible name. */
  label: string
  accept: string
  hint: string
  /** The chosen file, or null when the choice was cleared. */
  onFile: (file: File | null) => void
  fileName?: string | null
  disabled?: boolean
}

/**
 * Lab "Magnetic Drop Zone": a file field that leans toward an incoming drag and settles into a ready
 * state once a file lands. Clicking it, or focusing it and pressing Space, opens the file picker.
 */
export function MagneticDropZone({ label, accept, hint, onFile, fileName, disabled }: MagneticDropZoneProps) {
  const [hot, setHot] = useState(false)
  const [pull, setPull] = useState<string | undefined>(undefined)
  const id = useId()

  function lean(e: DragEvent<HTMLLabelElement> | PointerEvent<HTMLLabelElement>, strength: number) {
    if (!shouldAnimate()) return
    const r = e.currentTarget.getBoundingClientRect()
    const dx = (e.clientX - (r.left + r.width / 2)) / r.width
    const dy = (e.clientY - (r.top + r.height / 2)) / r.height
    setPull(`translate(${dx * strength}px, ${dy * strength * 0.8}px)`)
  }

  function onDragOver(e: DragEvent<HTMLLabelElement>) {
    if (disabled) return
    e.preventDefault()
    setHot(true)
    lean(e, 10)
  }

  function onDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault()
    setHot(false)
    setPull(undefined)
    if (disabled) return
    const f = e.dataTransfer.files?.[0]
    if (f) onFile(f)
  }

  function onChange(e: ChangeEvent<HTMLInputElement>) {
    onFile(e.target.files?.[0] ?? null)
  }

  const ready = !!fileName
  return (
    <label
      htmlFor={id}
      className={`drop-zone${hot ? ' drop-zone--hot' : ''}${ready ? ' drop-zone--ready' : ''}`}
      style={{ transform: pull }}
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={() => {
        setHot(false)
        setPull(undefined)
      }}
      onDrop={onDrop}
      onPointerMove={(e) => e.pointerType === 'mouse' && !hot && lean(e, 4)}
      onPointerLeave={() => !hot && setPull(undefined)}
    >
      <span className="drop-zone__label">{label}</span>
      <span className="drop-zone__icon" aria-hidden="true">
        {ready ? (
          <svg viewBox="0 0 256 256" fill="currentColor"><path d="M232.49,80.49l-128,128a12,12,0,0,1-17,0l-56-56a12,12,0,1,1,17-17L96,183,215.51,63.51a12,12,0,0,1,17,17Z" /></svg>
        ) : (
          <svg viewBox="0 0 256 256" fill="currentColor"><path d="M216.49,79.52l-56-56A12,12,0,0,0,152,20H56A20,20,0,0,0,36,40V216a20,20,0,0,0,20,20H200a20,20,0,0,0,20-20V88A12,12,0,0,0,216.49,79.52ZM160,57l23,23H160ZM60,212V44h76V92a12,12,0,0,0,12,12h48V212Zm96.49-75.51a12,12,0,0,1-17,17L132,146v34a12,12,0,0,1-24,0V146l-7.51,7.52a12,12,0,0,1-17-17l28-28a12,12,0,0,1,17,0Z" /></svg>
        )}
      </span>
      <span className="drop-zone__title">{ready ? fileName : 'Drop a photo here'}</span>
      <span className="drop-zone__hint">{ready ? 'Ready. Choose again to replace it.' : hint}</span>
      <input id={id} type="file" accept={accept} className="sr-only" aria-label={label} onChange={onChange} disabled={disabled} />
    </label>
  )
}
