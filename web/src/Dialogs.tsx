import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { BadgeCheck, ChevronRight, CircleAlert, Clock3, Copy, LoaderCircle, Printer, Ticket as TicketIcon, X } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { Artwork } from './Poster'
import { byID, money, position, serverTime, venue, type Ticket } from './model'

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

export function Pass({ ticket, verified }: { ticket: Ticket; verified: boolean }) {
  const show = byID(ticket.event_id)!
  const url = location.origin + '/?ticket=' + encodeURIComponent(ticket.ticket_id)
  const [copied, setCopied] = useState(false)
  const [manual, setManual] = useState(false)
  const copiedTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => clearTimeout(copiedTimer.current), [])
  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => setCopied(false), 2500)
    } catch { setManual(true) }
  }
  return <>
    {verified && <p className="verified"><BadgeCheck size={20} />Билет действителен</p>}
    <article className="pass">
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
      <div className="pass-code">
        <QRCodeSVG value={url} title="QR-код для проверки билета" size={140} level="M" marginSize={3} />
        <span><b>Ticket Drop</b><small>Учебный билет</small>
          <a href={url} target="_blank" rel="noreferrer">Проверить билет</a>
        </span>
      </div>
    </article>
    <div className="pass-actions">
      <button className="secondary" onClick={copy}><Copy size={17} />{copied ? 'Скопировано' : 'Ссылка'}</button>
      <button className="secondary" onClick={() => window.print()}><Printer size={17} />Печать / PDF</button>
    </div>
    {manual && <input className="copy-link" aria-label="Ссылка на билет" value={url} readOnly autoFocus onFocus={e => e.target.select()} />}
  </>
}

export function Wallet({ tickets, choose }: { tickets: Ticket[]; choose: (ticket: Ticket) => void }) {
  return <>
    {tickets.length === 0
      ? <div className="empty"><TicketIcon size={44} strokeWidth={1.3} /><h3>Здесь появятся ваши билеты</h3></div>
      : tickets.map(item => {
        const show = byID(item.event_id)!
        return <button key={item.ticket_id} className="wallet-item" onClick={() => choose(item)}>
          <span className={'thumb ' + show.id}><Artwork show={show} thumbnail /></span>
          <span><b>{show.name}</b><small>{show.date}, {show.time}</small><small>{position(item.seat_id)}</small></span>
          <ChevronRight size={18} />
        </button>
      })}
    <p className="hint">Билеты сохраняются только в этом браузере. Для другого устройства сохраните PDF. Локальная ссылка работает на этом компьютере.</p>
  </>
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
