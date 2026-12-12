import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Activity, ArrowRight, Ticket as TicketIcon } from 'lucide-react'
import '@fontsource-variable/manrope'
import '@fontsource/bebas-neue/latin-400.css'
import './style.css'
import { accessHold, byID, HttpError, message, money, newKey, position, readReservation, readTickets, request,
  saveReservation, saveTicket, serverTime, shows, validID, validTicket, venue, type Hold, type Reservation, type Show, type Ticket } from './model'
import { MotionControl, StageLights } from './Motion'
import { Poster } from './Poster'
import { SeatPicker } from './Hall'
import { Countdown, Dialog, Message, Pass, Progress, Wallet } from './Dialogs'

type Panel = 'booking' | 'wallet' | 'pass' | 'receipt' | 'verify' | 'none'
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
  const [volatile, setVolatile] = useState(false)
  const [held, setHeld] = useState<Exclude<Hold, Ticket>>()
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState<Action | 'verify' | null>(null)
  const [queue, setQueue] = useState(false)
  const inFlight = useRef(false)
  const walletButton = useRef<HTMLButtonElement>(null)
  const focusAfter = useRef<'wallet' | 'seat' | 'show' | 'resume' | null>(null)
  const lastSeat = useRef('')
  // A dismissed booking dialog must not lock the hall forever. Only the
  // server can tell an expired reservation from a payment with a lost reply.
  useEffect(() => {
    if (!held || !reservation || busy || problem || (panel !== 'booking' && panel !== 'none')) return
    const delay = Math.max(500, Date.parse(held.expires_at) - serverTime() + 150)
    const timer = window.setTimeout(() => void update(reservation, 'check'), delay)
    return () => clearTimeout(timer)
  }, [held, reservation, busy, problem, panel])
  useEffect(() => {
    if (panel !== 'none' || busy || !focusAfter.current) return
    const where = focusAfter.current
    focusAfter.current = null
    if (where === 'wallet') walletButton.current?.focus()
    else if (where === 'show') {
      const title = document.querySelector('h1')
      title?.focus({ preventScroll: true })
      title?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    }
    else if (where === 'resume') document.querySelector<HTMLButtonElement>('.summary .primary')?.focus()
    else document.getElementById('seat-' + lastSeat.current)?.focus()
  }, [panel, busy, show])

  useEffect(() => {
    if (!busy) return
    const timer = window.setTimeout(() => setQueue(true), 500)
    return () => clearTimeout(timer)
  }, [busy])

  useEffect(() => {
    const code = new URLSearchParams(location.search).get('ticket')
    if (code !== null) void verify(code)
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
    focusAfter.current = 'seat'
    setReservation(null)
    setVolatile(false)
    setHeld(undefined)
    saveReservation(null)
    setSeat('')
    setPanel('none')
    refresh(n => n + 1)
  }

  function changeShow(next: Show) {
    if (busy || reservation) return
    focusAfter.current = 'show'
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
    lastSeat.current = order.seat_id
    setBusy(action)
    setNotice('')
    setProblem('')
    setReservation(order)
    setVolatile(!saveReservation(order))
    try {
      const result = await accessHold(order, action)
      if (!result || result.status === 'released' || result.status === 'expired') {
        clearBooking()
        setNotice(result?.status === 'expired' ? 'Срок брони истёк. Выберите место заново.' : 'Бронь отменена.')
      } else if (result.status === 'sold') {
        const { ticket_id, event_id, seat_id, price, status } = result
        // Leave the owner key in this tab until the receipt is closed. A reload
        // can recover it via GET even if the browser blocked wallet storage.
        saveReservation({ ...order, id: result.id })
        setHeld(undefined)
        const saved = saveTicket({ ticket_id, event_id, seat_id, price, status })
        setTickets(readTickets())
        if (!saved) setProblem('Сохраните билет в PDF. Браузер не разрешил постоянное хранение.')
        setTicket(result)
        setPanel('receipt')
      } else {
        const current = { ...order, id: result.id }
        setVolatile(!saveReservation(current))
        setReservation(current)
        setHeld(result)
        setSeat('')
        setPanel('booking')
        refresh(n => n + 1)
      }
    } catch (error) {
      // Admission errors exclude a write only for a brand new attempt. A
      // rejected retry tells us nothing about the outcome of its predecessor.
      const fresh = !reservation && !order.id
      if (error instanceof HttpError && (
          (fresh && ((error.status === 429 && error.code === 'queue_full') ||
            (error.status === 503 && error.code === 'not_ready'))) ||
          (error.status === 404 && ['hold_not_found', 'event_not_found'].includes(error.code)) ||
          (error.status === 409 && ['seat_taken', 'key_conflict', 'hold_expired', 'hold_released'].includes(error.code)))) {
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
      if (!validID(id)) {
        setProblem('Билет не найден. Проверьте ссылку или QR-код.')
        return
      }
      const item = await request<Ticket>('tickets/' + encodeURIComponent(id))
      if (!validTicket(item) || item.ticket_id.toLowerCase() !== id.toLowerCase()) setProblem('Билет не найден.')
      else setTicket(item)
    } catch (error) {
      setProblem(error instanceof HttpError && [400, 404].includes(error.status)
        ? 'Билет не найден. Проверьте ссылку или QR-код.' : message(error))
    } finally { finish() }
  }

  function close() {
    if (busy) return
    if (panel === 'booking') {
      // A failed status check can leave an expired countdown on screen.
      // Retain the reservation for manual recovery without rearming its timer.
      if (problem) setHeld(undefined)
      focusAfter.current = 'resume'
      setNotice('Проверьте статус текущей брони перед новой покупкой.')
    } else if (panel === 'receipt') {
      clearBooking()
    } else {
      focusAfter.current = 'wallet'
    }
    setTicket(undefined)
    setPanel('none')
    setProblem('')
    if (panel === 'verify') {
      history.replaceState(null, '', location.pathname)
      // A QR visitor must never replay a POST for an unrelated reservation.
      if (initial) focusAfter.current = 'resume'
    }
  }

  const code = new URLSearchParams(location.search).get('ticket')
  return <>
    <StageLights />
    <header>
      <a className="brand" href="/" aria-label="Ticket Drop, на главную">
        <img src="/mark.svg" width={36} height={34} alt="" />TICKET DROP
      </a>
      <nav aria-label="Меню">
        <MotionControl />
        <a className="ops" href="/ops/" aria-label="Центр управления" title="Центр управления">
          <Activity size={18} /><span>Центр управления</span>
        </a>
        <button ref={walletButton} className="secondary wallet" aria-label="Мои билеты" disabled={!!busy} onClick={() => setPanel('wallet')}>
          <TicketIcon size={18} /><span>Мои билеты</span>{tickets.length > 0 && <b>{tickets.length}</b>}
        </button>
      </nav>
    </header>
    <main>
      <Poster locked={!!busy || !!reservation} show={show} select={changeShow} />
      <SeatPicker key={show.id} show={show} selected={seat} select={select} locked={!!busy}
        reserve={seat_id => update({ key: newKey(), event_id: show.id, seat_id }, 'check')}
        pending={reservation && !busy && panel === 'none'
          ? { seat: reservation.seat_id, resume: () => update(reservation, 'check') } : undefined}
        queue={queue} notice={notice} revision={revision} />
    </main>
    <footer>Учебная афиша. Все события вымышлены, оплата без списаний.</footer>

    {panel === 'booking' && reservation &&
      <Dialog title={problem ? 'Уточните статус брони' : held ? 'Место забронировано' : 'Проверяем бронь'}
        close={busy ? undefined : close}>
        {held && <>
          <Countdown until={held.expires_at} />
          <div className="order">
            <h3>{show.name}</h3>
            <p>{show.date} 2027 в {show.time}</p>
            <p>{venue}</p>
            <div><b>{position(held.seat_id)}</b><b>{money(held.price)}</b></div>
          </div>
          <p className="hint">Демо-оплата. Карта не нужна, деньги не спишутся.</p>
        </>}
        {volatile && <Message>Не обновляйте вкладку до получения билета. Браузер не сохранил данные брони.</Message>}
        {problem && <Message>{problem}</Message>}
        {busy ? <Progress queue={queue} /> :
          <>
            <button className="primary" onClick={() => update(reservation, !held || problem ? 'check' : 'buy')}>
              {!held || problem ? 'Проверить статус' : 'Оплатить ' + money(held.price)} <ArrowRight size={19} />
            </button>
            {held && <button className="cancel" onClick={() => update(reservation, 'cancel')}>Отменить бронь</button>}
            {problem && <button className="cancel" onClick={close}>Вернуться к схеме</button>}
          </>}
      </Dialog>}

    {panel === 'wallet' && <Dialog title="Мои билеты" close={close}>
      <Wallet tickets={tickets} choose={item => { setTicket(item); setPanel('pass') }} />
    </Dialog>}
    {(panel === 'pass' || panel === 'receipt') && ticket && <Dialog title="Ваш билет" close={close}>
      {problem && <Message>{problem}</Message>}
      <Pass ticket={ticket} verified={false} />
    </Dialog>}
    {panel === 'verify' && <Dialog title="Проверка билета" close={busy ? undefined : close}>
      {busy ? <Progress queue={queue} /> : ticket ? <Pass ticket={ticket} verified /> : <>
        <Message>{problem}</Message>
        {validID(code) && <button className="secondary" onClick={() => verify(code)}>Проверить ещё раз</button>}
      </>}
    </Dialog>}
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
