import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { ArrowRight, Check, LoaderCircle, RefreshCw, X } from 'lucide-react'
import { HttpError, message, money, position, request, validHall, type Hall, type Seat, type Show } from './model'

const rows = Array.from('ABCDEFGH')
const columns = Array.from({ length: 12 }, (_, i) => i + 1)
const tiers = [6500, 4500, 3000]

function navigate(event: KeyboardEvent<HTMLButtonElement>, id: string) {
  let row = rows.indexOf(id[0])
  let col = Number(id.slice(1))
  switch (event.key) {
    case 'ArrowLeft': col--; break
    case 'ArrowRight': col++; break
    case 'ArrowUp': row--; break
    case 'ArrowDown': row++; break
    case 'Home': col = 1; break
    case 'End': col = 12; break
    default: return
  }
  event.preventDefault()
  if (rows[row]) document.getElementById('seat-' + rows[row] + col)?.focus()
}

interface HallProps {
  show: Show
  locked: boolean
  selected: string
  select: (seat: string) => void
  reserve: (id: string) => void
  queue: boolean
  notice: string
  pending?: { seat: string; resume: () => void }
  revision: number
}

function Equalizer() {
  return <span className="equalizer" aria-hidden="true"><i /><i /><i /><i /><i /></span>
}

export function SeatPicker({ show, selected, select, locked, reserve, queue, notice, pending, revision }: HallProps) {
  const [hall, setHall] = useState<Hall>()
  const [error, setError] = useState('')
  const [overloaded, setOverloaded] = useState(false)
  const [retry, setRetry] = useState(0)
  const summary = useRef<HTMLDivElement>(null)
  const [cursor, setCursor] = useState('A1')
  const [conflict, setConflict] = useState(false)
  const [tier, setTier] = useState(0)

  useEffect(() => {
    let stopped = false
    let timer: number
    let active: AbortController | undefined
    async function refresh() {
      if (stopped) return
      clearTimeout(timer)
      active?.abort()
      active = undefined
      if (document.hidden) return
      const poll = new AbortController()
      active = poll
      const timeout = window.setTimeout(() => poll.abort(), 18000)
      try {
        const data = await request<Hall>('events/' + show.id + '/seats', {
          signal: poll.signal,
        })
        if (!validHall(data, show)) throw new Error('Incomplete hall')
        if (poll.signal.aborted) return
        setHall(data)
        setError('')
        setOverloaded(false)
      } catch (failure) {
        if (!stopped && active === poll) {
          setError(message(failure))
          setOverloaded(failure instanceof HttpError && failure.status === 429)
        }
      } finally { clearTimeout(timeout) }
      if (!stopped && active === poll) timer = window.setTimeout(refresh, 3000)
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearTimeout(timer)
      active?.abort()
      stopped = true
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [show.id, retry, revision])

  const seats = new Map(hall?.seats.map(seat => [seat.id, seat]))
  const available = hall?.seats.filter(seat => seat.status === 'free') ?? []
  const picked = seats.get(selected)
  const price = picked?.price ?? Math.min(...available.map(seat => seat.price))

  useEffect(() => {
    if (picked && picked.status !== 'free' && !locked) {
      setConflict(true)
      select('')
    }
  }, [picked, locked, select])

  useEffect(() => {
    if (selected) {
      summary.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    }
  }, [selected])

  function pick(seat: Seat) {
    if (pending || locked || seat.status !== 'free') return
    setTier(0)
    setConflict(false)
    select(selected === seat.id ? '' : seat.id)
  }

  const problem = error || notice || (conflict && 'Это место уже заняли. Выберите другое.')
  return <section className="picker" aria-label="Схема зала">
    <div className="picker-title">
      <h2>Выберите место</h2>
      <span className={'live' + (error ? ' offline' : '')}>
        <i />{overloaded ? 'Большой спрос' : error ? 'Нет связи' : hall ? 'Свободно ' + available.length + ' из 96' : 'Обновляем'}
      </span>
    </div>
    <div className="legend" role="group" aria-label="Подсветить места по цене">
      {tiers.map(value => <button key={value} data-price={value} onClick={() => setTier(value === tier ? 0 : value)}
        aria-pressed={tier === value} title={'Подсветить места за ' + money(value)}>
        <i />{money(value)}
      </button>)}
      <span><i />Занято</span>
    </div>
    <div className="hall">
      <div className={'stage' + (picked ? ' chosen' : '')}>
        <svg viewBox="0 0 480 44" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id="light" x2="0" y2="1">
              <stop stopColor="#e0e6ff" stopOpacity=".15" />
              <stop offset="1" stopColor="#e0e6ff" stopOpacity="0" />
            </linearGradient>
            <linearGradient id="edge" x2="1" y2="0">
              <stop stopColor="currentColor" stopOpacity=".25" />
              <stop offset=".5" stopColor="currentColor" />
              <stop offset="1" stopColor="currentColor" stopOpacity=".25" />
            </linearGradient>
          </defs>
          <path d="M 2 23 Q 240 -16 478 23 V44 H2 Z" fill="url(#light)" />
          <path d="M 2 23 Q 240 -16 478 23" fill="none" stroke="url(#edge)" strokeWidth="2" />
          <path className="sweep" d="M 2 23 Q 240 -16 478 23" fill="none" stroke="white"
            pathLength="100" strokeDasharray="6 110" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
        <Equalizer />Сцена<Equalizer />
      </div>
      <div className={'seats' + (hall ? ' ready' : '')} role="group" aria-label="Ряды A–H. Перемещайтесь стрелками и подтвердите выбор клавишей Enter">
        {rows.map((row,index) => <div className="seat-row" key={row} style={{'--row': index} as CSSProperties}>
          <span>{row}</span>
          {columns.map(col => {
            const id = row + col
            const seat = seats.get(id)
            const free = seat?.status === 'free'
            const active = id === selected
            const label = position(id) + (free ? ', ' + money(seat.price) : seat ? ', занято' : ', загрузка')
            return <button key={id} id={'seat-' + id} tabIndex={cursor === id ? 0 : -1}
              title={label} aria-label={label} aria-pressed={active} aria-disabled={!free || locked || !!pending}
              className={'seat' + (free && tier && seat.price !== tier && !active ? ' dim' : '')}
              data-price={free ? seat.price : undefined}
              onFocus={() => setCursor(id)} onKeyDown={e => navigate(e, id)}
              onClick={() => seat && pick(seat)}>
              {active ? <Check strokeWidth={3.5} /> : free ? col : seat ? <X strokeWidth={2.2} /> : null}
            </button>
          })}
          <span>{row}</span>
        </div>)}
      </div>
    </div>
    <div className="checkout" ref={summary}>
      {problem && <div role="alert" className="warning">{problem}
        {error && <button onClick={() => setRetry(t => t + 1)} aria-label="Обновить схему"><RefreshCw size={17} /></button>}
      </div>}
      <div className="summary" aria-live="polite">
        {pending ? <>
          <div><small>Моя бронь</small><b>{position(pending.seat)}</b></div>
          <button className="primary" onClick={pending.resume}>Проверить бронь <ArrowRight size={19} /></button>
        </> : <>
        <div key={picked?.id || 'empty'}>
          <small>{picked ? position(picked.id) : 'Цена билета'}</small>
          <strong>{Number.isFinite(price) ? (picked ? '' : 'от ') + money(price) : hall ? 'Мест нет' : '—'}</strong>
        </div>
        <button className="primary" disabled={!picked || picked.status !== 'free' || locked || !!error}
          onClick={() => picked && reserve(picked.id)}>
          {locked ? <><LoaderCircle className="spin" size={19} />{queue ? 'Ждём ответа' : 'Бронируем'}</> :
            <>Забронировать <ArrowRight size={19} /></>}
        </button>
        </>}
      </div>
    </div>
  </section>
}
