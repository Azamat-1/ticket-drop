import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight, CircleAlert, Clock3, LoaderCircle, X } from 'lucide-react'
import { Artwork } from './Poster'
import { byID, money, serverTime, venue, type Ticket } from './model'

export function Dialog({ title, close, children }: { title: string; close?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  useLayoutEffect(() => {
    // When a progress indicator replaces the focused button, restore the
    // keyboard target as soon as an action becomes available again.
    const dialog = ref.current!
    if (document.activeElement === document.body || document.activeElement === dialog) {
      dialog.querySelector<HTMLButtonElement>('button.primary, button.icon-button')?.focus()
    }
  })
  return <dialog ref={ref} aria-labelledby="dialog-title" onCancel={e => { e.preventDefault(); close?.() }}
    onClick={event => { if (event.target === event.currentTarget) close?.() }}>
    <div className="dialog-body">
      <div className="dialog-title">
        <h2 id="dialog-title">{title}</h2>
        {close && <button className="icon-button" aria-label="Закрыть" onClick={close}><X size={21} /></button>}
      </div>
      {children}
    </div>
  </dialog>
}

export function Message({ children }: { children: ReactNode }) {
  return <p role="alert" className="warning"><CircleAlert size={20} />{children}</p>
}

export function Progress({ queue }: { queue: boolean }) {
  return <span className="progress" role="status">
    <LoaderCircle className="spin" size={19} />
    {queue ? 'Ждём ответа сервера…' : 'Проверяем…'}
  </span>
}

export function Pass({ ticket }: { ticket: Ticket }) {
  const show = byID(ticket.event_id)!
  return <article className="pass">
    <div className={'pass-top ' + show.id}>
      <Artwork show={show} />
      <strong>{show.name}</strong>
      <span>{show.date} 2027 в {show.time}</span>
      <span>{venue}</span>
    </div>
    <div className="pass-data">
      <div><small>Ряд</small><b>{ticket.seat_id[0]}</b></div>
      <div><small>Место</small><b>{ticket.seat_id.slice(1)}</b></div>
      <div><small>Цена</small><b>{money(ticket.price)}</b></div>
    </div>
    <a className="pass-link" href={'/api/tickets/' + ticket.ticket_id} target="_blank" rel="noreferrer">
      Проверить билет в API <ArrowUpRight aria-hidden="true" size={18} />
    </a>
    <p className="hint">Чтобы вернуться к билету, сохраните ссылку до закрытия окна.</p>
  </article>
}

export function Countdown({ until }: { until: string }) {
  const [time, setTime] = useState(serverTime)
  const remaining = Math.max(0, Math.ceil((Date.parse(until) - time) / 1000))
  useEffect(() => {
    const interval = window.setInterval(() => setTime(serverTime()), 500)
    return () => clearInterval(interval)
  }, [])
  return <div className={'timer' + (remaining < 30 ? ' urgent' : '')}>
    <Clock3 size={19} /> До конца брони
    <b role="timer">{String(Math.floor(remaining / 60)).padStart(2, '0')}:{String(remaining % 60).padStart(2, '0')}</b>
  </div>
}
