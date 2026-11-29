/** Lab components animate only for people who have not asked for reduced motion, and never under test. */
export function shouldAnimate(): boolean {
  if (import.meta.env.MODE === 'test') return false
  try {
    return !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return true
  }
}

/** How long Hold to Confirm has to be held. Short under test so specs can hold it for real. */
export const HOLD_MS = import.meta.env.MODE === 'test' ? 20 : 900
