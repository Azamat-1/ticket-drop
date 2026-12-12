export const shows = [
  { id: 'neon', name: 'NEON TIDE', date: '17 апреля', time: '20:00', style: 'Виртуальная сцена' },
  { id: 'orbit', name: 'ORBIT', date: '8 мая', time: '19:00', style: 'Техно' },
  { id: 'pulse', name: 'PULSE', date: '22 мая', time: '20:00', style: 'Инди-рок' },
] as const

export type Show = typeof shows[number]
export const byID = (id: string) => shows.find(show => show.id === id)
export const venue = 'Казань, зал «Волна»'
export const money = (value: number) => new Intl.NumberFormat('ru-RU').format(value) + ' ₽'
export const position = (id: string) => 'Ряд ' + id[0] + ', место ' + id.slice(1)

export type Seat = { id: string; price: number; status: 'free' | 'held' | 'sold' }
export type Hall = { event_id: string; seats: Seat[]; updated_at: string }
export type Ticket = { ticket_id: string; seat_id: string; event_id: string; price: number; status: 'sold' }
export type Hold = Omit<Ticket, 'status' | 'ticket_id'> & { id: string; expires_at: string; status: 'held' | 'expired' | 'released' } | Ticket
export type Reservation = { key: string; id?: string; event_id: string; seat_id: string }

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
  if (res.status === 204) return undefined as T
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new HttpError(res.status, body?.code || 'unknown')
  if (!body) throw new Error('Unexpected response')
  return body
}

export function accessHold(reservation: Reservation, action: 'check' | 'cancel' | 'buy') {
  const { key, id, event_id, seat_id } = reservation
  const headers = { 'Idempotency-Key': key }
  if (!id) {
    return request<Hold>('holds', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_id, seat_id }),
    })
  }
  const path = 'holds/' + encodeURIComponent(id)
  if (action === 'cancel') return request<void>(path, { method: 'DELETE', headers })
  if (action === 'buy') return request<Hold>(path + '/confirm', { method: 'POST', headers })
  return request<Hold>(path, { headers })
}

const storage = { tickets: 'ticketdrop.tickets', hold: 'ticketdrop.reservation' }
export function readTickets(): Ticket[] {
  try {
    const items = JSON.parse(localStorage.getItem(storage.tickets) || '[]')
    return items.filter((t: Ticket) => t.status === 'sold' && byID(t.event_id) && t.ticket_id && t.seat_id)
  } catch { return [] }
}

export function saveTickets(tickets: Ticket[]) {
  try { localStorage.setItem(storage.tickets, JSON.stringify(tickets)); return true }
  catch { return false }
}

export function readReservation(): Reservation | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(storage.hold) || 'null')
    return value?.key && value?.seat_id && byID(value.event_id) ? value : null
  } catch { return null }
}

export function saveReservation(value: Reservation | null) {
  try {
    if (value) sessionStorage.setItem(storage.hold, JSON.stringify(value))
    else sessionStorage.removeItem(storage.hold)
  } catch { /* The current tab still keeps the reservation in memory. */ }
}
