// Run only against a disposable local stack. Sells one demo seat per show.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import jsQR from 'jsqr'

const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8080/')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'Expected a local test server')
assert.ok(process.env.CI === 'true' || process.env.E2E_ALLOW_PURCHASE === '1',
  'Use a fresh test stack and set E2E_ALLOW_PURCHASE=1 for three demo purchases')

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined })
const errors = []
const button = (page, name) => page.getByRole('button', { name })

async function checkReceipt(page, url) {
  const qr = page.locator('.pass-code svg')
  assert.ok(await qr.isVisible())
  // Rasterize what the component rendered. A link alone cannot prove the QR works.
  const pixels = await qr.evaluate(async svg => {
    const image = new Image()
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(svg))
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 180
    const ctx = canvas.getContext('2d')
    ctx.drawImage(image, 0, 0, 180, 180)
    return [...ctx.getImageData(0, 0, 180, 180).data]
  })
  assert.equal(jsQR(new Uint8ClampedArray(pixels), 180, 180)?.data, url)
  // Keep the system clipboard untouched and never open a native print dialog.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.lastCopy = text } } })
    window.print = () => { window.printRequested = true }
  })
  await button(page, 'Ссылка').click()
  await button(page, 'Скопировано').waitFor()
  assert.equal(await page.evaluate(() => window.lastCopy), url)
  await button(page, 'Печать / PDF').click()
  assert.ok(await page.evaluate(() => window.printRequested))
  await page.emulateMedia({ media: 'print' })
  assert.ok(await qr.isVisible())
  assert.ok(await page.locator('.pass-actions').isHidden())
  const pdf = await page.pdf({ format: 'A4', printBackground: true })
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
  await page.emulateMedia({ media: 'screen' })
}

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(base.href)
  await page.locator('.seat[data-price]').first().waitFor()
  assert.equal(await page.locator('.seat').count(), 96)
  assert.equal(await button(page, 'Забронировать').isDisabled(), true)
  assert.equal(await page.locator('a[href="/ops/"]').count(), 1)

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

  const tier = page.locator('.legend button[data-price="6500"]')
  await tier.click()
  assert.equal(await tier.getAttribute('aria-pressed'), 'true')
  assert.equal(await page.locator('.seat.dim').count(), 72)
  const first = page.locator('.seat[data-price]').first()
  const id = await first.getAttribute('id')
  const seat = page.locator('#' + id)
  await seat.focus()
  await page.keyboard.press('Enter')
  assert.equal(await seat.getAttribute('aria-pressed'), 'true')
  assert.equal(await page.locator('.seat.dim').count(), 0)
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
  const passLink = page.getByRole('link', { name: 'Проверить билет' })
  const url = new URL(await passLink.getAttribute('href'))
  assert.equal(url.origin, base.origin)
  assert.deepEqual([...url.searchParams.keys()], ['ticket'])
  assert.ok(url.searchParams.get('ticket'))
  await checkReceipt(page, url.href)
  // A stale but well-formed record in either storage must not beat the server.
  await page.evaluate(() => {
    const key = 'ticketdrop.tickets'
    const currentKey = Object.keys(localStorage).find(k => k.startsWith('ticketdrop.ticket.'))
    const { ticket: old } = JSON.parse(localStorage.getItem(currentKey))
    localStorage.removeItem(currentKey)
    localStorage.setItem(key, JSON.stringify([{ ...old, seat_id: 'H12', price: 3000 }]))
    sessionStorage.setItem(key, JSON.stringify([{ ...old, ticket_id: old.ticket_id.toUpperCase(), event_id: 'pulse' }]))
  })
  const recovered = page.waitForResponse(res => res.url().endsWith('/api/holds/' + original.id))
  await page.reload()
  assert.equal((await recovered).request().method(), 'GET')
  assert.equal(await passLink.getAttribute('href'), url.href)
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('ticketdrop.ticket.'))
    .map(k => JSON.parse(localStorage.getItem(k)).ticket)),
    [{ ticket_id: url.searchParams.get('ticket'), seat_id: original.seat_id,
      event_id: original.event_id, price: original.price, status: 'sold' }])
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
  await button(page, 'Ссылка').click()
  assert.equal(await page.getByLabel('Ссылка на билет').inputValue(), url.href)
  console.log('PASS — price highlighting, QR decoding, clipboard fallback, print, PDF and receipt reload')
  const [verification] = await Promise.all([page.context().waitForEvent('page'), passLink.click()])
  await verification.getByText('Билет действителен').waitFor()
  assert.equal(verification.url(), url.href)
  await verification.close()
  await button(page, 'Закрыть').click()
  assert.equal(await page.evaluate(() => sessionStorage.getItem('ticketdrop.reservation')), null)
  await page.reload()
  await button(page, /Мои билеты/).click()
  await page.locator('.wallet-item').click()
  assert.equal(await passLink.getAttribute('href'), url.href)
  await button(page, 'Закрыть').click()

  const visitor = await browser.newPage()
  visitor.on('pageerror', error => errors.push(error.message))
  const lookup = await visitor.request.get(base.origin + '/api/tickets/' + url.searchParams.get('ticket'))
  assert.equal(lookup.status(), 200)
  assert.deepEqual(await lookup.json(), { ticket_id: url.searchParams.get('ticket'), seat_id: original.seat_id,
    event_id: original.event_id, price: original.price, status: 'sold' })
  await visitor.goto(url.href)
  await visitor.getByText('Билет действителен').waitFor()
  await visitor.goto(base.origin + '/?ticket=invalid')
  await visitor.getByText(/Билет не найден/).waitFor()
  for (const { id, name } of catalog.slice(1)) {
    await button(page, 'Выбрать концерт ' + name).click()
    await page.locator('.seat[data-price]').first().click()
    await button(page, 'Забронировать').click()
    await page.getByRole('dialog').getByText(name, {exact: true}).waitFor()
    await button(page, /Оплатить/).click()
    const link = await passLink.getAttribute('href')
    assert.equal(new URL(link).origin, base.origin)
    await visitor.goto(link)
    await visitor.getByText('Билет действителен').waitFor()
    assert.equal(await visitor.locator('.pass-top.' + id + ' strong').innerText(), name)
    await visitor.locator('.pass-top img').evaluate(img => img.decode())
    await button(page, 'Закрыть').click()
  }
  await page.reload()
  await button(page, /Мои билеты/).click()
  assert.equal(await page.locator('.wallet-item').count(), 3)
  for (const { id, name } of catalog) {
    const item = page.locator('.wallet-item').filter({hasText: name})
    await item.locator('.thumb.' + id + ' img').evaluate(img => img.decode())
  }
  console.log('PASS — all three posters, purchases, guest verifications and wallet thumbnails')
  assert.deepEqual(errors, [])
  console.log('PASS — mobile payment, QR link, saved ticket, public verification and invalid code')
} finally {
  await browser.close()
}
