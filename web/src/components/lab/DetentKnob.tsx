import { useRef, type KeyboardEvent, type PointerEvent } from 'react'

const LEDS = 9
const SWEEP = 135 // degrees either side of top
const DRAG_PX = 24 // pointer travel per notch

interface DetentKnobProps {
  label: string
  /** Where the pointer sits, from -1 (fully left) to 1 (fully right). */
  position: number
  valueNow: number
  valueText: string
  valueMin: number
  valueMax: number
  /** Turn by whole notches: positive turns up. */
  onStep: (notches: number) => void
}

/** Lab "Detent Knob": a dial that clicks between notches. Drag it, scroll it, or use the arrow keys. */
export function DetentKnob({ label, position, valueNow, valueText, valueMin, valueMax, onStep }: DetentKnobProps) {
  const drag = useRef<{ x: number; y: number; done: number } | null>(null)
  const p = Math.max(-1, Math.min(1, position))
  const lit = Math.round(((p + 1) / 2) * (LEDS - 1))

  function onKeyDown(e: KeyboardEvent) {
    const step = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -1 : 0
    if (step) {
      e.preventDefault()
      onStep(step)
    }
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    e.currentTarget.setPointerCapture?.(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY, done: 0 }
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d) return
    const travel = e.clientX - d.x - (e.clientY - d.y)
    const notches = Math.trunc(travel / DRAG_PX) - d.done
    if (notches) {
      d.done += notches
      onStep(notches)
    }
  }

  return (
    <div
      className="detent-knob"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuenow={valueNow}
      aria-valuemin={valueMin}
      aria-valuemax={valueMax}
      aria-valuetext={valueText}
      style={{ ['--deg' as string]: `${p * SWEEP}deg` }}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
    >
      {Array.from({ length: LEDS }, (_, i) => {
        const a = ((-SWEEP + (i * 2 * SWEEP) / (LEDS - 1)) * Math.PI) / 180
        return (
          <span
            key={i}
            className={`detent-knob__led${i <= lit ? ' detent-knob__led--on' : ''}`}
            style={{ transform: `translate(${Math.sin(a) * 17}px, ${-Math.cos(a) * 17}px)` }}
            aria-hidden="true"
          />
        )
      })}
      <span className="detent-knob__cap" aria-hidden="true" />
    </div>
  )
}
