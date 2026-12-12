// Motion preferences, keyboard navigation and the ops console. No real commands.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8080/')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined })
const errors = []
const button = (p, name) => p.getByRole('button', { name })
const motion = p => p.evaluate(() => document.getAnimations().filter(a => a.playState === 'running')
  .map(a => a.animationName || a.transitionProperty))
const fits = async p => assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

async function openBooking(page) {
  const id = randomUUID()
  await page.route('**/api/holds', route => route.fulfill({ status: 201, json: {
    ...route.request().postDataJSON(), id, price: 6500, status: 'held',
    expires_at: new Date(Date.now() + 180000).toISOString(),
  } }))
  await page.route('**/api/holds/' + id, route => route.fulfill({ status: 404, json: { code: 'hold_not_found' } }))
  await button(page, 'Забронировать').click()
  await page.getByRole('timer').waitFor()
}

try {
  const page = await browser.newPage({ reducedMotion: 'no-preference', viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(base.href)
  await page.locator('.seat[data-price]').first().waitFor()
  const animated = await motion(page)
  for (const effect of ['spotlight', 'tide', 'sweep', 'meter']) assert.ok(animated.includes(effect), effect)
  const light = () => page.locator('.rig').evaluate(el => getComputedStyle(el).color)
  const neon = await light()
  await button(page, 'Выбрать концерт ELDEN RING').click()
  await page.waitForFunction(() => document.activeElement?.tagName === 'H1')
  await page.waitForFunction(color => getComputedStyle(document.querySelector('.rig')).color !== color, neon)
  await page.locator('.seat[data-price]').first().click()
  assert.equal(await page.locator('.stage.chosen').count(), 1)
  await openBooking(page)
  await page.waitForFunction(() => !document.getAnimations().some(a =>
    a.playState === 'running' && a.effect.getTiming().iterations === Infinity))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.matches('.summary .primary'))
  await button(page, 'Выключить анимацию').click()
  assert.deepEqual(await motion(page), [])
  await page.reload()
  await button(page, 'Включить анимацию').waitFor()
  assert.deepEqual(await motion(page), [])
  for (const width of [320, 390, 768, 821, 1024, 1121, 1150, 1201]) {
    await page.setViewportSize({ width, height: 820 })
    await fits(page)
    assert.ok(await page.locator('.lineup').evaluate(el=>el.scrollWidth <= el.clientWidth + 1))
  }
  console.log('PASS — changing stage lights, keyboard focus, modal pause, saved preference, responsive layout')

  const reduce = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 320, height: 800 } })
  reduce.on('pageerror', error => errors.push(error.message))
  await reduce.goto(base.href)
  await reduce.locator('.seat[data-price]').first().click()
  await openBooking(reduce)
  await reduce.getByRole('dialog').waitFor()
  assert.deepEqual(await motion(reduce), [])
  await fits(reduce)
  console.log('PASS — reduced motion including dialog backdrop')

  // Simulate an accepted command followed by a lost status response.
  let commands = 0, loseStatus = false, malformed = true
  await page.route('**/control/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/control/queue-off' && route.request().method() === 'POST') {
      commands++
      loseStatus = true
      return route.fulfill({ status: 202, body: '' })
    }
    if (path !== '/control/status') return route.abort()
    if (malformed) return route.fulfill({ json: {} })
    if (loseStatus) return route.fulfill({ status: 503, body: '' })
    return route.fulfill({ json: { ready: [true, true], seen: 1, trial: false, queue: !commands,
      waiting: 0, active: 0, slow: 0, burst: 0, lost: 0,
      history: [{ at: Date.now(), rps: 0, p95: 0, fail: 0, waiting: 0 }], events: [], grafana_port: '17300' } })
  })
  await page.setViewportSize({ width: 320, height: 800 })
  await page.goto(new URL('/ops/', base).href)
  await page.getByRole('alert').waitFor()
  malformed = false
  await button(page, 'Выключить очередь').waitFor()
  assert.match(await page.locator('.graph').nth(1).locator('strong').innerText(), /—/)
  await button(page, 'Выключить очередь').click()
  await page.getByText(/Нет связи со шлюзом/).waitFor()
  assert.equal(commands, 1)
  loseStatus = false
  await button(page, 'Включить очередь').waitFor()
  assert.equal(await page.getByRole('alert').count(), 0)
  assert.equal(new URL(await page.getByRole('link', {name:'Grafana'}).getAttribute('href')).port, '17300')
  assert.deepEqual(await motion(page), [])
  await fits(page)
  assert.deepEqual(errors, [])
  console.log('PASS — ops refresh after lost status, Grafana port, shared motion setting')
} finally {
  await browser.close()
}
