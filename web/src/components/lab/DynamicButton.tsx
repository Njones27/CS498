import { useLayoutEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

interface DynamicButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Changes whenever the label does, so the new label crossfades in. Defaults to the children when they are text. */
  labelKey?: string
  children: ReactNode
}

/**
 * Lab "Dynamic Button": the button's width eases to fit its label, and a new label crossfades in.
 * It is a plain button underneath, so its accessible name is its current label.
 */
export function DynamicButton({ labelKey, children, className = '', ...rest }: DynamicButtonProps) {
  const button = useRef<HTMLButtonElement>(null)
  const label = useRef<HTMLSpanElement>(null)
  const key = labelKey ?? (typeof children === 'string' ? children : undefined)

  useLayoutEffect(() => {
    const b = button.current
    const l = label.current
    if (!b || !l || typeof ResizeObserver === 'undefined') return
    // The button's own padding and border, measured once at its natural size.
    b.style.width = ''
    const chrome = b.offsetWidth - l.offsetWidth
    const fit = () => {
      b.style.width = `${l.offsetWidth + chrome}px`
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(l)
    return () => observer.disconnect()
  }, [])

  return (
    <button ref={button} className={`dyn-button ${className}`.trim()} {...rest}>
      <span ref={label} key={key} className="dyn-button__label">
        {children}
      </span>
    </button>
  )
}
