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

async function admissionAndRetry() {
  const page = await mockPage()
  const keys = []
  const hold = { ...seat, status: 'held', id: randomUUID(), expires_at: new Date(Date.now() + 180000).toISOString() }
  await page.route('**/api/holds**', route => {
    keys.push(route.request().headers()['idempotency-key'])
    switch (keys.length) {
      case 1: return route.fulfill({ status: 429, json: { code: 'queue_full' } })
      case 2: return route.abort()
      case 3: return route.fulfill({ status: 503, json: { code: 'not_ready' } })
      case 4: return route.fulfill({ json: hold })
      case 5: return route.fulfill({ status: 404, contentType: 'text/html', body: 'proxy unavailable' })
      case 6: return route.fulfill({ json: { ...hold, ...ticket } })
      default: return route.fallback()
    }
  })
  await page.goto(base.href)
  await page.locator('#seat-C5[data-price]').click()
  await button(page, 'Забронировать').click()
  await page.getByText(/Сейчас большой спрос/).waitFor()
  assert.equal(await button(page, 'Выбрать концерт ELDEN RING').isEnabled(), true)
  await page.reload()
  await page.locator('#seat-C5[data-price]').click()
  assert.equal(keys.length, 1)
  await button(page, 'Забронировать').click()
  await button(page, 'Проверить статус').click()
  await button(page, 'Проверить статус').click()
  await button(page, /Оплатить/).click()
  await button(page, 'Проверить статус').waitFor()
  assert.ok(await page.evaluate(() => document.activeElement?.closest('dialog') != null))
  await button(page, 'Проверить статус').click()
  await checkTicket(page)
  assert.notEqual(keys[0], keys[1])
  assert.equal(new Set(keys.slice(1)).size, 1)
  await page.close()
}

async function storageFailure() {
  const page = await mockPage()
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (name, value) {
      if ((this === localStorage && name === 'ticketdrop.tickets') || name === 'ticketdrop.reservation')
        throw new DOMException('Storage unavailable', 'QuotaExceededError')
      return set.call(this, name, value)
    }
  })
  let hold
  await page.route('**/api/holds**', route => {
    if (new URL(route.request().url()).pathname === '/api/holds') {
      hold = { ...route.request().postDataJSON(), price: 4500, status: 'held', id: randomUUID(),
        expires_at: new Date(Date.now() + 180000).toISOString() }
      return route.fulfill({ status: 201, json: hold })
    }
    return route.fulfill({ json: { ...hold, status: 'sold', ticket_id: randomUUID() } })
  })
  await page.goto(base.href)
  for (const id of ['C5', 'C6']) {
    await page.locator('#seat-' + id + '[data-price]').click()
    await button(page, 'Забронировать').click()
    await page.getByText(/Не обновляйте вкладку/).waitFor()
    await button(page, /Оплатить/).click()
    await page.getByText(/Сохраните билет в PDF/).waitFor()
    await button(page, 'Закрыть').click()
  }
  await page.reload()
  await button(page, 'Мои билеты').click()
  assert.equal(await page.locator('.wallet-item').count(), 2)
  await page.close()
}

async function hiddenExpiry() {
  const page = await mockPage()
  const hold = { ...seat, status: 'held', id: randomUUID(), expires_at: new Date(Date.now() + 2000).toISOString() }
  await page.route('**/api/holds**', route => route.fulfill({
    json: route.request().method() === 'GET' ? { ...hold, status: 'expired' } : hold,
  }))
  await page.goto(base.href)
  await page.locator('#seat-C5[data-price]').click()
  await button(page, 'Забронировать').click()
  await button(page, /Оплатить/).waitFor()
  await page.keyboard.press('Escape')
  await button(page, 'Проверить бронь').waitFor()
  await page.getByText(/Срок брони истёк/).waitFor()
  assert.ok(await button(page, 'Выбрать концерт LADY GAGA').isEnabled())
  await page.close()
}

try {
  await admissionAndRetry()
  await storageFailure()
  await hiddenExpiry()
  console.log('PASS — admission refusal, ambiguous retries, quota, keyboard and hidden expiry')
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
