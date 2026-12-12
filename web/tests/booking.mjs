// Run only against a disposable local stack. Sells one demo seat per show.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8080/')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'Expected a local test server')
assert.ok(process.env.CI === 'true' || process.env.E2E_ALLOW_PURCHASE === '1',
  'Use a fresh test stack and set E2E_ALLOW_PURCHASE=1 for three demo purchases')

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined })
const errors = []
const button = (page, name) => page.getByRole('button', { name })

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(base.href)
  await page.locator('.seat[data-price]').first().waitFor()
  assert.equal(await page.locator('.seat').count(), 96)
  assert.equal(await button(page, 'Забронировать').isDisabled(), true)
  assert.equal(await page.locator('a[href="/ops/"]').count(), 1)

  assert.equal(await page.locator('.legend [data-price]').count(), 3)
  assert.equal(await page.locator('.legend button').count(), 0)
  const catalog = (await (await page.request.get(new URL('/api/events', base).href)).json()).events
  assert.deepEqual(catalog.map(e => e.name), ['NEON TIDE', 'ELDEN RING', 'LADY GAGA'])
  for (const {name, id} of [...catalog.slice(1), catalog[0]]) {
    await button(page, 'Выбрать концерт ' + name).click()
    await page.getByRole('heading', { name, exact: true }).waitFor()
    const cover = page.locator('.cover.' + id + ' .art')
    await cover.evaluate(img => img.decode())
    assert.equal(await cover.evaluate(img => img.getAnimations().length), 0)
    await page.locator('.seat[data-price]').first().waitFor()
  }

  const first = page.locator('.seat[data-price]').first()
  const id = await first.getAttribute('id')
  const seat = page.locator('#' + id)
  await seat.focus()
  await page.keyboard.press('Enter')
  assert.equal(await seat.getAttribute('aria-pressed'), 'true')
  await button(page, 'Забронировать').click()
  await page.getByRole('timer').waitFor()
  await page.reload()
  await page.getByRole('timer').waitFor()
  await button(page, 'Отменить бронь').click()
  await page.getByText('Бронь отменена.').waitFor()
  await page.locator('#' + id + '[data-price]').waitFor()
  console.log('PASS — three events, 96 seats, keyboard, reload, cancellation')

  // Drop a real response after commit. A retry must return the very same hold.
  let original
  await page.route('**/api/holds', async route => {
    const response = await route.fetch()
    original = await response.json()
    await route.abort()
  }, { times: 1 })
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await seat.click()
  await button(page, 'Забронировать').click()
  await button(page, 'Проверить статус').waitFor()
  assert.equal(original.status, 'held')
  const replay = page.waitForResponse(res => res.url().endsWith('/api/holds'))
  await button(page, 'Проверить статус').click()
  const response = await replay
  assert.equal(response.status(), 200)
  assert.equal((await response.json()).id, original.id)
  await page.getByRole('timer').waitFor()
  console.log('PASS — dropped response, idempotent recovery')

  await button(page, /Оплатить/).click()
  await page.getByRole('heading', { name: 'Ваш билет' }).waitFor()
  const passLink = page.getByRole('link', { name: 'Проверить билет в API' })
  const visitor = await browser.newPage()
  visitor.setDefaultTimeout(15000)
  visitor.on('pageerror', error => errors.push(error.message))
  async function verify({ id, name }, seatID) {
    await page.getByRole('heading', { name: 'Ваш билет' }).waitFor()
    assert.equal(await page.locator('.pass-top.' + id + ' strong').innerText(), name)
    await page.locator('.pass-top img').evaluate(img => img.decode())
    const url = new URL(await passLink.getAttribute('href'), base)
    assert.equal(url.origin, base.origin)
    assert.match(url.pathname, /^\/api\/tickets\/[0-9a-f-]{36}$/)
    assert.equal(url.search, '')
    const [tab] = await Promise.all([page.context().waitForEvent('page'), passLink.click()])
    await tab.waitForURL(url.href)
    await tab.close()
    const response = await visitor.request.get(url.href)
    assert.equal(response.status(), 200)
    const ticket = await response.json()
    assert.deepEqual(ticket, { ticket_id: url.pathname.split('/').pop(), seat_id: seatID,
      event_id: id, price: 6500, status: 'sold' })
    await visitor.goto(base.origin + '/?ticket=' + ticket.ticket_id)
    await visitor.waitForURL(url.href)
    await button(page, 'Закрыть').click()
    assert.equal(await page.evaluate(() => sessionStorage.getItem('ticketdrop.reservation')), null)
    assert.equal(await page.evaluate(() => localStorage.getItem('ticketdrop.tickets')), null)
  }
  const link = await passLink.getAttribute('href')
  await page.reload()
  assert.equal(await passLink.getAttribute('href'), link)
  await verify(catalog[0], original.seat_id)
  console.log('PASS — mobile payment, receipt reload and public REST lookup')

  await visitor.goto(base.origin + '/?ticket=invalid')
  await visitor.waitForURL(base.origin + '/api/tickets/invalid')
  assert.equal((await visitor.request.get(visitor.url())).status(), 404)
  for (const show of catalog.slice(1)) {
    await button(page, 'Выбрать концерт ' + show.name).click()
    const next = page.locator('.seat[data-price]').first()
    const seatID = (await next.getAttribute('id')).slice('seat-'.length)
    await next.click()
    await button(page, 'Забронировать').click()
    await page.getByRole('dialog').getByText(show.name, {exact: true}).waitFor()
    await button(page, /Оплатить/).click()
    await verify(show, seatID)
  }
  await page.reload()
  await page.locator('.seat[data-price]').first().waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.deepEqual(errors, [])
  console.log('PASS — three posters and sales, legacy links, 404 and closed receipt cleanup')
} finally {
  await browser.close()
}
