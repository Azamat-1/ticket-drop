import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Activity, ArrowRight, Ticket as TicketIcon } from 'lucide-react'
import '@fontsource-variable/manrope'
import '@fontsource/bebas-neue/latin-400.css'
import './style.css'
import { accessHold, byID, HttpError, message, money, newKey, position, readReservation, readTickets, request,
  saveReservation, saveTickets, shows, venue, type Hold, type Reservation, type Show, type Ticket } from './model'
import { Poster } from './Poster'
import { SeatPicker } from './Hall'
import { Countdown, Dialog, Message, Pass, Progress, Wallet } from './Dialogs'

type Panel = 'booking' | 'wallet' | 'pass' | 'verify' | 'none'
type Action = 'check' | 'buy' | 'cancel'

function App() {
  const [initial] = useState(readReservation)
  const [show, setShow] = useState<Show>(byID(initial?.event_id || '') || shows[0])
  const [seat, setSeat] = useState('')
  const [revision, refresh] = useState(0)
  const [tickets, setTickets] = useState(readTickets)
  const [ticket, setTicket] = useState<Ticket>()
  const [panel, setPanel] = useState<Panel>('none')
  const [reservation, setReservation] = useState<Reservation | null>(initial)
  const [held, setHeld] = useState<Exclude<Hold, Ticket>>()
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState<Action | 'verify' | null>(null)
  const [queue, setQueue] = useState(false)
  const inFlight = useRef(false)

  useEffect(() => {
    if (!busy) return
    const timer = window.setTimeout(() => setQueue(true), 500)
    return () => clearTimeout(timer)
  }, [busy])

  useEffect(() => {
    const code = new URLSearchParams(location.search).get('ticket')
    if (code) void verify(code)
    else if (initial) void update(initial, 'check')
    const sync = () => setTickets(readTickets())
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])

  function finish() {
    inFlight.current = false
    setQueue(false)
    setBusy(null)
  }

  function clearBooking() {
    setReservation(null)
    setHeld(undefined)
    saveReservation(null)
    setSeat('')
    setPanel('none')
    refresh(n => n + 1)
  }

  function changeShow(next: Show) {
    if (busy) return
    setSeat('')
    setNotice('')
    setShow(next)
  }

  function select(next: string) {
    setSeat(next)
    setNotice('')
  }

  async function update(order: Reservation, action: Action) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(action)
    setNotice('')
    setProblem('')
    setReservation(order)
    saveReservation(order)
    try {
      const result = await accessHold(order, action)
      if (!result || result.status === 'released' || result.status === 'expired') {
        clearBooking()
        setNotice(result?.status === 'expired' ? 'Срок брони истёк. Выберите место заново.' : 'Бронь отменена.')
      } else if (result.status === 'sold') {
        const { ticket_id, event_id, seat_id, price, status } = result
        const updated: Ticket[] = [{ ticket_id, event_id, seat_id, price, status },
          ...readTickets().filter(t => t.ticket_id !== ticket_id)]
        setTickets(updated)
        if (!saveTickets(updated)) setProblem('Сохраните билет в PDF. Браузер не разрешил запись в хранилище.')
        clearBooking()
        setTicket(result)
        setPanel('pass')
      } else {
        const current = { ...order, id: result.id }
        saveReservation(current)
        setReservation(current)
        setHeld(result)
        setSeat('')
        setPanel('booking')
        refresh(n => n + 1)
      }
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 ||
          ['seat_taken', 'key_conflict', 'hold_expired', 'hold_released'].includes(error.code))) {
        clearBooking()
        setNotice(message(error))
      } else {
        // On a lost response, keep the same key. Replaying the request recovers
        // the first result even if another replica processes the retry.
        setProblem(message(error))
        setPanel('booking')
      }
    } finally { finish() }
  }

  async function verify(id: string) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy('verify')
    setPanel('verify')
    setTicket(undefined)
    setProblem('')
    try {
      const item = await request<Ticket>('tickets/' + encodeURIComponent(id))
      if (item.status !== 'sold' || !byID(item.event_id)) setProblem('Билет не найден.')
      else setTicket(item)
    } catch (error) {
      setProblem(error instanceof HttpError && [400, 404].includes(error.status)
        ? 'Билет не найден. Проверьте ссылку или QR-код.' : message(error))
    } finally { finish() }
  }

  function close() {
    setPanel('none')
    setProblem('')
    if (panel === 'verify') {
      history.replaceState(null, '', location.pathname)
      if (initial) void update(initial, 'check')
    }
  }

  const code = new URLSearchParams(location.search).get('ticket')
  return <>
    <header>
      <a className="brand" href="/" aria-label="Ticket Drop, на главную">
        <img src="/mark.svg" width={36} height={34} alt="" />TICKET DROP
      </a>
      <nav aria-label="Меню">
        <a className="ops" href="/ops/" aria-label="Центр управления" title="Центр управления">
          <Activity size={18} /><span>Центр управления</span>
        </a>
        <button className="secondary" disabled={!!busy} onClick={() => setPanel('wallet')}>
          <TicketIcon size={18} />Мои билеты{tickets.length > 0 && <b>{tickets.length}</b>}
        </button>
      </nav>
    </header>
    <main>
      <Poster show={show} select={changeShow} />
      <SeatPicker key={show.id} show={show} selected={seat} select={select} locked={!!busy}
        reserve={seat_id => update({ key: newKey(), event_id: show.id, seat_id }, 'check')}
        queue={queue} notice={notice} revision={revision} />
    </main>
    <footer>Учебная афиша. Все события вымышлены, оплата без списаний.</footer>

    {panel === 'booking' && reservation &&
      <Dialog title={held ? 'Место забронировано' : 'Проверяем бронь'}>
        {held && <>
          <Countdown until={held.expires_at} onEnd={() => {
            if (!problem && !busy) void update(reservation, 'check')
          }} />
          <div className="order">
            <h3>{show.name}</h3>
            <p>{show.date} 2027 в {show.time}</p>
            <p>{venue}</p>
            <div><b>{position(held.seat_id)}</b><b>{money(held.price)}</b></div>
          </div>
          <p className="hint">Демо-оплата. Карта не нужна, деньги не спишутся.</p>
        </>}
        {problem && <Message>{problem}</Message>}
        {busy ? <Progress queue={queue} /> :
          <>
            <button className="primary" onClick={() => update(reservation, !held || problem ? 'check' : 'buy')}>
              {!held || problem ? 'Проверить статус' : 'Оплатить ' + money(held.price)} <ArrowRight size={19} />
            </button>
            {held && <button className="cancel" onClick={() => update(reservation, 'cancel')}>Отменить бронь</button>}
            {!held && problem && <button className="cancel" onClick={() => {
              clearBooking()
              setNotice('Если место забронировалось, оно освободится автоматически.')
            }}>Вернуться к схеме</button>}
          </>}
      </Dialog>}

    {panel === 'wallet' && <Dialog title="Мои билеты" close={close}>
      <Wallet tickets={tickets} choose={item => { setTicket(item); setPanel('pass') }} />
    </Dialog>}
    {panel === 'pass' && ticket && <Dialog title="Ваш билет" close={close}>
      {problem && <Message>{problem}</Message>}
      <Pass ticket={ticket} verified={false} />
    </Dialog>}
    {panel === 'verify' && <Dialog title="Проверка билета" close={busy ? undefined : close}>
      {busy ? <Progress queue={queue} /> : ticket ? <Pass ticket={ticket} verified /> : <>
        <Message>{problem}</Message>
        <button className="secondary" onClick={() => code && verify(code)}>Проверить ещё раз</button>
      </>}
    </Dialog>}
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
