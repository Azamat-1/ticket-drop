// Only the frontend is live. Intercept every API call and block all other writes.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8080/')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'Expected a local test server')
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined })
const seat = { event_id: 'neon', seat_id: 'C5', price: 4500 }
const ticket = { ...seat, status: 'sold', ticket_id: randomUUID() }
const seats = Array.from({ length: 96 }, (_, i) => ({
  id: 'ABCDEFGH'[Math.floor(i / 12)] + (i % 12 + 1), price: seat.price, status: 'free',
}))
const errors = []
const button = (page, name) => page.getByRole('button', { name })

async function mockPage() {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (req.method() === 'GET' && !path.startsWith('/api/')) return route.continue()
    if (req.method() === 'GET' && path === '/api/events/neon/seats') {
      return route.fulfill({ json: { event_id: 'neon', seats } })
    }
    errors.push(`Unexpected ${req.method()} ${path}`)
    return route.abort()
  })
  return page
}

async function lostPayment(sold) {
  const page = await mockPage()
  const hold = { ...seat, status: 'held', id: randomUUID(), expires_at: new Date(Date.now() + 180000).toISOString() }
  const calls = []
  const keys = new Set()
  await page.route('**/api/holds**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    keys.add(req.headers()['idempotency-key'])
    calls.push(req.method())
    if (req.method() === 'POST' && path === '/api/holds') return route.fulfill({ status: 201, json: hold })
    if (req.method() === 'POST' && path === `/api/holds/${hold.id}/confirm`) return route.abort()
    if (path !== `/api/holds/${hold.id}`) return route.fallback()
    if (req.method() === 'DELETE') return route.fulfill({ status: 409, json: { code: 'already_sold' } })
    if (req.method() === 'GET') return route.fulfill({ json: sold ? { ...hold, ...ticket } : hold })
    return route.fallback()
  })
  await page.goto(base.href)
  await page.locator('#seat-C5[data-price]').click()
  await button(page, 'Забронировать').click()
  await button(page, /Оплатить/).click()
  await button(page, 'Проверить статус').waitFor()
  if (sold) {
    await button(page, 'Отменить бронь').click()
    await checkTicket(page)
    assert.equal(await page.evaluate(() => sessionStorage.getItem('ticketdrop.reservation')), null)
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('ticketdrop.tickets'))), [ticket])
    assert.deepEqual(calls, ['POST', 'POST', 'DELETE', 'GET'])
  } else {
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await button(page, 'Проверить бронь').click()
    await button(page, /Оплатить/).waitFor()
    await page.getByRole('dialog').getByText('Ряд C, место 5').waitFor()
    assert.deepEqual(calls, ['POST', 'POST', 'GET'])
  }
  assert.ok(keys.size === 1 && [...keys][0], 'Expected the same owner key throughout recovery')
  await page.close()
}

async function checkTicket(page) {
  const link = page.getByRole('link', { name: 'Проверить билет' })
  assert.equal(await link.getAttribute('href'), base.origin + '/?ticket=' + ticket.ticket_id)
}

try {
  await lostPayment(true)
  await lostPayment(false)
  console.log('PASS — lost payment response, already_sold recovery, dismiss and resume a hold')

  const page = await mockPage()
  await page.addInitScript(valid => localStorage.setItem('ticketdrop.tickets',
    JSON.stringify([null, { ...valid, seat_id: 5 }, valid, { ...valid, price: null }])), ticket)
  await page.goto(base.href)
  await button(page, 'Мои билеты').click()
  await page.locator('.wallet-item').click()
  await checkTicket(page)
  assert.deepEqual(errors, [])
  console.log('PASS — wallet keeps the valid ticket among damaged records')
} finally {
  await browser.close()
}
