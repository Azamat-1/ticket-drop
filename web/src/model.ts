export const shows = [
  { id: 'neon', name: 'NEON TIDE', date: '17 апреля', time: '20:00', style: 'Виртуальная сцена',
    subtitle: 'Хацунэ Мику', art: 'neon', thumb: 'neon' },
  { id: 'orbit', name: 'ELDEN RING', date: '8 мая', time: '19:00', style: 'Музыка из игр',
    subtitle: 'Симфонический оркестр', art: 'elden-ring', thumb: 'elden-ring-thumb' },
  { id: 'pulse', name: 'LADY GAGA', date: '22 мая', time: '20:00', style: 'Дарк-поп',
    subtitle: 'The Witcher 4 × Jujutsu Kaisen', art: 'lady-gaga', thumb: 'lady-gaga-thumb' },
] as const

export type Show = typeof shows[number]
export const byID = (id: string) => shows.find(show => show.id === id)
export const venue = 'Казань, зал «Волна»'
const currency = new Intl.NumberFormat('ru-RU')
export const money = (value: number) => currency.format(value) + ' ₽'
export const position = (id: string) => 'Ряд ' + id[0] + ', место ' + id.slice(1)

export type Seat = { id: string; price: number; status: 'free' | 'held' | 'sold' }
export type Hall = { event_id: string; seats: Seat[]; updated_at: string }
export type Ticket = { ticket_id: string; seat_id: string; event_id: string; price: number; status: 'sold' }
export type Hold = Omit<Ticket, 'status' | 'ticket_id'> & { id: string; expires_at: string; status: 'held' | 'expired' | 'released' } | (Ticket & { id: string })
export type Reservation = { key: string; id?: string; event_id: string; seat_id: string }

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const seatID = /^[A-H](?:[1-9]|1[0-2])$/
function validSeat(value: unknown): value is string {
  return typeof value === 'string' && seatID.test(value)
}
function validID(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value)
}
function validPrice(value: number) {
  return Number.isSafeInteger(value) && value > 0
}
export function validTicket(ticket: Ticket | null): ticket is Ticket {
  return !!ticket && ticket.status === 'sold' && !!byID(ticket.event_id) && validSeat(ticket.seat_id)
    && validID(ticket.ticket_id) && validPrice(ticket.price)
}
export function validHall(data: Hall, show: Show) {
  return data?.event_id === show.id && Array.isArray(data.seats) && data.seats.length === 96
    && data.seats.every(s => validSeat(s?.id) && ['held', 'sold', 'free'].includes(s.status) && validPrice(s.price))
    && new Set(data.seats.map(s => s.id)).size === 96
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
  }
}

export function message(error: unknown) {
  if (error instanceof HttpError) {
    if (error.status === 429) return 'Сейчас большой спрос. Повторите через несколько секунд.'
    if (error.code === 'seat_taken') return 'Это место уже заняли. Выберите другое на схеме.'
    if (error.code === 'hold_expired') return 'Срок брони истёк. Выберите место заново.'
    if (error.code === 'hold_released') return 'Эту бронь отменили. Выберите место заново.'
    if (error.status === 404) return 'Запись не найдена. Проверьте ссылку или обновите страницу.'
    if (error.status < 500) return 'Не удалось выполнить запрос. Повторите попытку.'
  }
  return 'Нет ответа от сервера. Проверьте соединение и повторите попытку.'
}

// UUIDs are also proof of ownership. Do not put them into the URL, logs or QR.
export function newKey() {
  if (crypto.randomUUID) return crypto.randomUUID()
  // crypto.randomUUID is unavailable over HTTP when testing on a phone on the LAN.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (v, i) =>
    ([4, 6, 8, 10].includes(i) ? '-' : '') + v.toString(16).padStart(2, '0')).join('')
}

let clockOffset = 0
export const serverTime = () => Date.now() + clockOffset

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch('/api/' + path, {
    cache: 'no-store', signal: AbortSignal.timeout(18000), ...options,
  })
  // An HTTP Date has one-second precision. Correct large client clock skew
  // without letting a delayed seat poll move an active countdown backwards.
  if (path.startsWith('holds') && res.ok) {
    const server = Date.parse(res.headers.get('Date') ?? '')
    const skew = server - Date.now()
    clockOffset = Math.abs(skew) > 1000 ? skew : 0
  }
  if (res.status === 204 && options.method === 'DELETE') return undefined as T
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new HttpError(res.status, body?.code || 'unknown')
  if (!body || options.method === 'DELETE') throw new Error('Unexpected response')
  return body
}

export async function accessHold(reservation: Reservation, action: 'check' | 'cancel' | 'buy'): Promise<Hold | void> {
  const { key, id, event_id, seat_id } = reservation
  const headers = { 'Idempotency-Key': key }
  let result: Hold
  if (!id) {
    result = await request<Hold>('holds', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_id, seat_id }),
    })
  } else {
    const path = 'holds/' + encodeURIComponent(id)
    if (action === 'cancel') {
      try {
        await request<void>(path, { method: 'DELETE', headers })
        return
      } catch (error) {
        // A successful payment may have lost its response. Recover the ticket below.
        if (!(error instanceof HttpError && error.status === 409 && error.code === 'already_sold')) throw error
      }
    }
    result = action === 'buy'
      ? await request<Hold>(path + '/confirm', { method: 'POST', headers })
      : await request<Hold>(path, { headers })
  }
  if (!validID(result.id) || (id && result.id !== id) || result.seat_id !== seat_id || result.event_id !== event_id || !validPrice(result.price) ||
      (result.status === 'sold' ? !validTicket(result) :
        !['held', 'expired', 'released'].includes(result.status) || !Number.isFinite(Date.parse(result.expires_at)))) {
    throw new Error('Invalid hold response')
  }
  return result
}

const storage = { tickets: 'ticketdrop.tickets', hold: 'ticketdrop.reservation' }
let unsaved: Ticket[] = []

function storedTickets(source: 'localStorage' | 'sessionStorage'): Ticket[] {
  try {
    const items = JSON.parse(window[source].getItem(storage.tickets) || '[]')
    return Array.isArray(items) ? items.filter(validTicket) : []
  } catch { return [] }
}

export function readTickets(): Ticket[] {
  const items = [...unsaved, ...storedTickets('sessionStorage'), ...storedTickets('localStorage')]
  return [...new Map(items.map(t => [t.ticket_id, t])).values()]
}

export function saveTickets(tickets: Ticket[]) {
  const serialized = JSON.stringify(tickets)
  try {
    localStorage.setItem(storage.tickets, serialized)
  } catch {
    unsaved = tickets
    try { sessionStorage.setItem(storage.tickets, serialized) } catch { /* Memory only. */ }
    return false
  }
  unsaved = []
  try { sessionStorage.removeItem(storage.tickets) } catch { /* Already persisted. */ }
  return true
}

export function readReservation(): Reservation | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(storage.hold) || 'null')
    return validID(value?.key) && validSeat(value.seat_id) && byID(value.event_id)
      && (value.id === undefined || validID(value.id)) ? value : null
  } catch { return null }
}

export function saveReservation(value: Reservation | null): boolean {
  try {
    if (value) sessionStorage.setItem(storage.hold, JSON.stringify(value))
    else sessionStorage.removeItem(storage.hold)
    return true
  } catch { return false }
}
