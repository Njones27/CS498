import { useCallback, useLayoutEffect, useRef, type ReactNode } from 'react'

const FADE = '24px'

/** Lab "Scroll Fade List": a scrolling surface whose top and bottom fade only where more content is hidden. */
export function ScrollFade({ children, className = '' }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const update = useCallback(() => {
    const el = ref.current
    if (!el) return
    const rest = el.scrollHeight - el.clientHeight - el.scrollTop
    el.style.setProperty('--fade-top', el.scrollTop > 2 ? FADE : '0px')
    el.style.setProperty('--fade-bottom', rest > 2 ? FADE : '0px')
  }, [])

  useLayoutEffect(() => {
    update()
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [update, children])

  return (
    <div ref={ref} className={`scroll-fade ${className}`.trim()} onScroll={update}>
      {children}
    </div>
  )
}
