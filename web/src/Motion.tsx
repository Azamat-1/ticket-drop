import { useLayoutEffect, useState } from 'react'
import { Pause, Play } from 'lucide-react'
import './motion.css'

const key = 'ticketdrop.pauseMotion'
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')

function motionEnabled() {
  try { return !reduced.matches && localStorage.getItem(key) !== 'yes' }
  catch { return !reduced.matches }
}

export function MotionControl() {
  const [enabled, setEnabled] = useState(motionEnabled)
  useLayoutEffect(() => {
    const sync = () => setEnabled(motionEnabled())
    const storage = (event: StorageEvent) => {
      if (!event.key || event.key === key) sync()
    }
    const visibility = () => document.documentElement.toggleAttribute('data-hidden', document.hidden)
    visibility()
    reduced.addEventListener('change', sync)
    window.addEventListener('storage', storage)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      reduced.removeEventListener('change', sync)
      window.removeEventListener('storage', storage)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [])
  useLayoutEffect(() => {
    document.documentElement.dataset.motion = enabled ? 'on' : 'off'
  }, [enabled])
  function toggle() {
    setEnabled(!enabled)
    try {
      if (enabled) localStorage.setItem(key, 'yes')
      else localStorage.removeItem(key)
    } catch { /* Still works for this visit when storage is blocked. */ }
  }
  const Icon = enabled ? Pause : Play
  return <button className="motion" type="button" onClick={toggle}
    aria-label={enabled ? 'Выключить анимацию' : 'Включить анимацию'}>
    <Icon size={15} fill="currentColor" />
  </button>
}

// Independent layers keep atmospheric motion away from the artwork and controls.
export function StageLights() {
  return <div className="rig" aria-hidden="true">
    <i className="beam west" /><i className="beam east" />
    <i className="dust" />
    <svg viewBox="0 0 1440 200" preserveAspectRatio="none">
      {Array.from({length: 14}, (_, i) =>
        <path key={i} d={`M-80 ${54 + i * 8} C360 ${320 - i * 6} 780 ${30 + i * 12} 1050 134 S1480 ${-60 + i * 13} 1560 60`} />)}
    </svg>
  </div>
}
