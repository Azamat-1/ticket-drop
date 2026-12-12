// Only the frontend is live. Intercept every API call and block all other writes.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8080/')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'Expected a local test server')
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined })
const seat = { event_id: 'neon', seat_id: 'C5', price: 4500 }
const ticket = { ...seat, status: 'sold', ticket_id: randomUUID() }
const secondTicket = { ...ticket, seat_id: 'C6', ticket_id: randomUUID() }
const seats = Array.from({ length: 96 }, (_, i) => ({
  id: 'ABCDEFGH'[Math.floor(i / 12)] + (i % 12 + 1), price: seat.price, status: 'free',
}))
const errors = []
const button = (page, name) => page.getByRole('button', { name })
const pending = page => page.evaluate(() => JSON.parse(sessionStorage.getItem('ticketdrop.reservation')))

const walletRecords = page => page.evaluate(() => Object.keys(localStorage)
  .filter(key => key.startsWith('ticketdrop.ticket.')).map(key => JSON.parse(localStorage.getItem(key)).ticket))

async function mockPage(context) {
  const page = context ? await context.newPage() : await browser.newPage({ serviceWorkers: 'block' })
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
    assert.equal((await pending(page)).id, hold.id)
    await button(page, 'Закрыть').click()
    assert.equal(await pending(page), null)
    assert.deepEqual(await walletRecords(page), [ticket])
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

async function unrelatedReservation() {
  const page = await mockPage()
  // The original POST lost its response. Only an explicit resume may replay it.
  const order = { key: randomUUID(), event_id: 'neon', seat_id: 'C6' }
  await page.goto(base.href)
  await page.evaluate(({ order, ticket }) => {
    sessionStorage.setItem('ticketdrop.reservation', JSON.stringify(order))
    localStorage.setItem('ticketdrop.tickets', JSON.stringify([ticket]))
  }, { order, ticket })
  await page.route('**/api/tickets/' + ticket.ticket_id, route =>
    route.request().method() === 'GET' ? route.fulfill({ json: ticket }) : route.fallback())
  for (const code of [ticket.ticket_id, '']) {
    await page.goto(base.origin + '/?ticket=' + code)
    await page.getByText(code ? 'Билет действителен' : /Билет не найден/).waitFor()
    assert.deepEqual(await pending(page), order)
    await button(page, 'Закрыть').click()
    await button(page, 'Проверить бронь').waitFor()
    assert.equal(new URL(page.url()).search, '')
    assert.deepEqual(await pending(page), order)
  }
  await button(page, 'Мои билеты').click()
  await page.locator('.wallet-item').click()
  await checkTicket(page)
  await button(page, 'Закрыть').click()
  assert.deepEqual(await pending(page), order)
  await page.route('**/api/holds', route => route.fulfill({ json: {
    ...seat, seat_id: order.seat_id, id: randomUUID(), status: 'held', expires_at: new Date(Date.now() + 180000).toISOString(),
  } }))
  const resumed = page.waitForRequest('**/api/holds')
  await button(page, 'Проверить бронь').click()
  assert.equal((await resumed).headers()['idempotency-key'], order.key)
  await page.getByRole('dialog').getByText('Ряд C, место 6').waitFor()
  await page.close()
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
      if ((this === localStorage && name.startsWith('ticketdrop.ticket')) || name === 'ticketdrop.reservation')
        throw new DOMException('Storage unavailable', 'QuotaExceededError')
      return set.call(this, name, value)
    }
  })
  await page.goto(base.href)
  for (const item of [ticket, secondTicket]) {
    await submitPayment(page, item, { expectWarning: true })
    await page.getByText(/Сохраните билет в PDF/).waitFor()
    await button(page, 'Закрыть').click()
  }
  await page.reload()
  await button(page, 'Мои билеты').click()
  assert.equal(await page.locator('.wallet-item').count(), 2)
  await page.close()
}

async function submitPayment(page, item, { expectWarning = false, barrier } = {}) {
  const id = randomUUID()
  await page.route('**/api/holds', route => route.fulfill({ status: 201, json: {
    ...route.request().postDataJSON(), id, price: item.price, status: 'held', expires_at: new Date(Date.now() + 180000).toISOString(),
  } }), { times: 1 })
  await page.route('**/api/holds/' + id + '/confirm', async route => {
    if (barrier) await barrier()
    return route.fulfill({ json: { ...item, id } })
  }, { times: 1 })
  await page.locator('#seat-' + item.seat_id + '[data-price]').click()
  await button(page, 'Забронировать').click()
  if (expectWarning) await page.getByText(/Не обновляйте вкладку/).waitFor()
  await button(page, /Оплатить/).click()
}

async function unreadableWallet() {
  const page = await mockPage()
  await page.addInitScript(() => {
    const get = Storage.prototype.getItem
    Storage.prototype.getItem = function (key) {
      if (key.startsWith('ticketdrop.ticket')) throw new DOMException('Storage unavailable', 'SecurityError')
      return get.call(this, key)
    }
  })
  await page.goto(base.href)
  await page.evaluate(item => localStorage.setItem('ticketdrop.tickets', JSON.stringify([item])), secondTicket)
  await submitPayment(page, ticket)
  await page.getByText(/Сохраните билет в PDF/).waitFor()
  const { id, key } = await pending(page)
  await page.route('**/api/holds/' + id, route =>
    route.request().method() === 'GET' && route.request().headers()['idempotency-key'] === key
      ? route.fulfill({ json: { ...ticket, id } }) : route.fallback(), { times: 1 })
  await page.reload()
  await checkTicket(page)
  // A failed read must not turn a populated wallet into an empty one on write.
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['ticketdrop.tickets'])), [secondTicket])
  await button(page, 'Закрыть').click()
  await button(page, 'Мои билеты').click()
  await page.locator('.wallet-item').click()
  await checkTicket(page)
  await page.close()
}

async function storageRestored() {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await mockPage(context)
  await page.goto(base.href)
  // The first purchase has to survive in this tab until storage is writable.
  await page.evaluate(() => {
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key.startsWith('ticketdrop.ticket.')) {
        Storage.prototype.setItem = original
        throw new DOMException('Storage unavailable', 'QuotaExceededError')
      }
      return original.call(this, key, value)
    }
  })
  await submitPayment(page, ticket)
  await page.getByText(/Сохраните билет в PDF/).waitFor()
  assert.deepEqual(await walletRecords(page), [])
  await button(page, 'Закрыть').click()
  await submitPayment(page, secondTicket)
  await page.getByRole('heading', { name: 'Ваш билет' }).waitFor()
  const other = await mockPage(context)
  await page.close()
  await other.goto(base.href)
  await button(other, 'Мои билеты').click()
  await other.locator('.wallet-item').nth(1).waitFor()
  assert.deepEqual((await walletRecords(other)).sort((a, b) => a.seat_id.localeCompare(b.seat_id)), [ticket, secondTicket])
  await context.close()
}

async function concurrentPayments() {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const items = [ticket, secondTicket]
  const tabs = await Promise.all(items.map(() => mockPage(context)))
  await Promise.all(tabs.map(page => page.goto(base.href)))
  // Make both servers return the payment result at the same time.
  let arrivals = 0, release
  const gate = new Promise(resolve => { release = resolve })
  function barrier() {
    if (++arrivals === 2) release()
    return gate
  }
  await Promise.all(tabs.map((page, i) => submitPayment(page, items[i], { barrier })))
  await Promise.all(tabs.map(async page => {
    await page.getByRole('heading', { name: 'Ваш билет' }).waitFor()
    await button(page, 'Закрыть').click()
    await button(page, 'Мои билеты').click()
    await page.locator('.wallet-item').nth(1).waitFor()
    await page.reload()
    await button(page, 'Мои билеты').click()
    await page.locator('.wallet-item').nth(1).waitFor()
    const saved = await walletRecords(page)
    assert.deepEqual(saved.sort((a, b) => a.seat_id.localeCompare(b.seat_id)), items)
  }))
  await context.close()
}

async function hiddenExpiry(unavailable = false) {
  const page = await mockPage()
  let reads = 0
  const hold = { ...seat, status: 'held', id: randomUUID(), expires_at: '' }
  await page.route('**/api/holds**', route => {
    if (route.request().method() === 'GET') {
      if (++reads === 1 && unavailable) return route.fulfill({ status: 503, json: { code: 'not_ready' } })
      return route.fulfill({ json: { ...hold, status: 'expired' } })
    }
    hold.expires_at = new Date(Date.now() + 2000).toISOString()
    return route.fulfill({ json: hold })
  })
  await page.goto(base.href)
  await page.locator('#seat-C5[data-price]').click()
  await button(page, 'Забронировать').click()
  await button(page, /Оплатить/).waitFor()
  await page.keyboard.press('Escape')
  await button(page, 'Проверить бронь').waitFor()
  if (unavailable) {
    await button(page, 'Вернуться к схеме').click()
    // Wait beyond the 500 ms retry delay. Closing the warning must stick.
    await page.waitForTimeout(1100)
    assert.equal(reads, 1)
    assert.equal(await page.getByRole('dialog').count(), 0)
    await button(page, 'Проверить бронь').click()
  }
  await page.getByText(/Срок брони истёк/).waitFor()
  assert.ok(await button(page, 'Выбрать концерт LADY GAGA').isEnabled())
  await page.close()
}

try {
  await admissionAndRetry()
  await storageFailure()
  await hiddenExpiry()
  await hiddenExpiry(true)
  console.log('PASS — admission refusal, ambiguous retries, quota, keyboard and hidden expiry')
  await lostPayment(true)
  await lostPayment(false)
  console.log('PASS — lost payment response, already_sold recovery, dismiss and resume a hold')
  await unrelatedReservation()
  await unreadableWallet()
  await storageRestored()
  await concurrentPayments()
  console.log('PASS — unrelated reservation, unreadable wallet, restored storage, concurrent purchases in two tabs')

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
