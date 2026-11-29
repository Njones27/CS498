import { useEffect, useRef, useState } from 'react'
import { shouldAnimate } from './motion'

const GLYPHS = '~<@>^=:][#)*%+/'
const DURATION_MS = 520

/**
 * Lab "Scramble Text": when `text` changes, the new value resolves left to right out of noise.
 * The first render, and every render under reduced motion, shows the text as it is.
 */
export function ScrambleText({ text, className }: { text: string; className?: string }) {
  const [shown, setShown] = useState<string | null>(null)
  const previous = useRef(text)

  useEffect(() => {
    if (previous.current === text) return
    previous.current = text
    if (!shouldAnimate()) return
    let frame = 0
    const start = performance.now()
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / DURATION_MS)
      let out = ''
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        out += p >= i / text.length + 0.25 || ch === ' ' ? ch : GLYPHS[Math.floor(Math.random() * GLYPHS.length)]
      }
      if (p < 1) {
        setShown(out)
        frame = requestAnimationFrame(tick)
      } else {
        setShown(null)
      }
    }
    frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      setShown(null)
    }
  }, [text])

  return <span className={className}>{shown ?? text}</span>
}
