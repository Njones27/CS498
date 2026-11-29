import { useLayoutEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { shouldAnimate } from './motion'

interface DynamicButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Changes whenever the label does, so the new label crossfades in. Defaults to the children when they are text. */
  labelKey?: string
  children: ReactNode
}

/** How long the width ease runs (matches the `.dyn-button` transition), plus a little slack. */
const EASE_MS = 400

/**
 * Lab "Dynamic Button": the button's width eases to fit its label, and a new label crossfades in.
 * It is a plain button underneath, so its accessible name is its current label.
 *
 * At rest the button has no inline width, so it is always exactly as wide as its label, whatever
 * the font or the surrounding layout does. A fixed width is set only while easing from the old
 * label's width to the new one, and is cleared as soon as that ease ends.
 */
export function DynamicButton({ labelKey, children, className = '', ...rest }: DynamicButtonProps) {
  const button = useRef<HTMLButtonElement>(null)
  const lastWidth = useRef<number | null>(null)
  const key = labelKey ?? (typeof children === 'string' ? children : undefined)

  useLayoutEffect(() => {
    const b = button.current
    if (!b) return
    const from = lastWidth.current
    b.style.width = ''
    const to = b.getBoundingClientRect().width
    lastWidth.current = to
    if (from == null || Math.abs(from - to) < 1 || !shouldAnimate()) return

    b.style.width = `${from}px`
    void b.offsetWidth // commit the starting width so the change below transitions
    b.style.width = `${to}px`
    const release = () => {
      b.style.width = ''
      lastWidth.current = b.getBoundingClientRect().width
    }
    const timer = window.setTimeout(release, EASE_MS)
    return () => {
      window.clearTimeout(timer)
      b.style.width = ''
    }
  }, [key])

  return (
    <button ref={button} className={`dyn-button ${className}`.trim()} {...rest}>
      <span key={key} className="dyn-button__label">
        {children}
      </span>
    </button>
  )
}
