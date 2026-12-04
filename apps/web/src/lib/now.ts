import { useEffect, useState } from 'react'

/**
 * Un « maintenant » qui avance toutes les `periodMs`, tant que quelque chose tourne :
 * la seconde pour un chronomètre, la minute pour une ancienneté ou un agenda.
 */
export function useNow(active: boolean, periodMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), periodMs)
    return () => window.clearInterval(timer)
  }, [active, periodMs])
  return now
}
