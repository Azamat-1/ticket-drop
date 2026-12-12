// All traffic stays on the local gateway. run.py prepares and audits the
// hidden inventory outside the measured interval and restores the queue.
import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

if (!/^\d{1,5}$/.test(__ENV.GATEWAY_PORT) || +__ENV.GATEWAY_PORT > 65535) throw new Error('Use python3 load/run.py');
const origin = 'http://127.0.0.1:' + __ENV.GATEWAY_PORT;
const profile = __ENV.PROFILE;
const burst = profile === 'queue-on' || profile === 'queue-off';
const fixed = (vus, iterations) => ({ executor: 'per-vu-iterations', vus, iterations, maxDuration: '45s' });
const arrival = (rate, duration) => ({
  executor: 'constant-arrival-rate', rate, duration, timeUnit: '1s', preAllocatedVUs: 72, maxVUs: 72,
});
const plans = {
  'last-seat': [fixed(50, 20), 1000],
  // Close the window between the last intended launch and the next tick.
  browse: [arrival(60, '29995ms'), 1800],
  purchase: [arrival(4, '14995ms'), 180],
  'queue-off': [fixed(60, 10), 600],
  'queue-on': [fixed(60, 10), 600],
};
if (!plans[profile] || !__ENV.RUN_ID) throw new Error('Use python3 load/run.py');
const [scenario, requests] = plans[profile];

const thresholds = {
  checks: ['rate==1'], http_req_failed: ['rate==0'], http_reqs: ['count==' + requests],
  http_req_duration: ['p(95)<1000'],
};
if (profile === 'last-seat') {
  thresholds.created = ['count==1'];
  thresholds.taken = ['count==999'];
}
if (profile === 'purchase') thresholds.created = ['count==60'];
if (profile === 'queue-on') thresholds.rejected = ['count==0'];
if (profile === 'queue-off') thresholds.ok = ['count>0'];

export const options = {
  scenarios: { local: scenario }, thresholds, maxRedirects: 0,
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
  systemTags: ['method', 'status', 'scenario', 'expected_response', 'name'],
};

const created = new Counter('created');
const taken = new Counter('taken');
const rejected = new Counter('rejected');
const failed = new Counter('server_errors');
const network = new Counter('network_errors');
const ok = new Counter('ok');
const successTime = new Trend('success_ms', true);
const allowed = {
  browse: http.expectedStatuses(200),
  create: http.expectedStatuses(201),
  last: http.expectedStatuses(201, 409),
  wave: http.expectedStatuses(200, 429),
};
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function request(method, path, key, data, callback, validate) {
  const headers = key ? { 'Idempotency-Key': key, 'Content-Type': 'application/json' } : {};
  const r = http.request(method, origin + path, data ? JSON.stringify(data) : null, {
    headers, responseCallback: callback, timeout: '12s', tags: { name: profile },
  });
  let body = {};
  try { body = r.json(); } catch (_) { /* counted as a failed contract below */ }
  const status = r.status;
  const success = status >= 200 && status < 300;
  if (success) successTime.add(r.timings.duration);
  ok.add(Number(success));
  created.add(Number(status === 201));
  taken.add(Number(status === 409));
  rejected.add(Number(status === 429));
  failed.add(Number(status >= 500));
  network.add(Number(status === 0));
  const valid = check(r, { 'HTTP and JSON contract': () => body && validate(status, body) });
  return valid ? body : null;
}
const rowPrices = [6500, 6500, 4500, 4500, 4500, 3000, 3000, 3000];
const catalog = [['neon', 'NEON TIDE'], ['orbit', 'ELDEN RING'], ['pulse', 'LADY GAGA']];
function validMap(status, body) {
  return status === 200 && body.event_id === 'lab' && Array.isArray(body.seats) && body.seats.length === 96
    && body.seats.every((seat, i) => {
      const row = Math.floor(i / 12);
      return seat?.id === 'ABCDEFGH'[row] + (i % 12 + 1)
        && seat.status === 'free' && seat.price === rowPrices[row];
    });
}
function validCatalog(status, body) {
  return status === 200 && Array.isArray(body.events) && body.events.length === catalog.length
    && body.events.every((event, i) => event?.id === catalog[i][0] && event.name === catalog[i][1]
      && event.total === 96 && Number.isInteger(event.available)
      && event.available >= 0 && event.available <= event.total);
}

export default function () {
  const i = exec.scenario.iterationInTest;
  // A delayed final scheduler tick must never start an extra purchase.
  // The thresholds still reject missed launches and unexpected HTTP counts.
  if ((profile === 'purchase' && i >= 60) || (profile === 'browse' && i >= 1800)) return;
  if (burst) {
    // Aligned bursts, not a closed loop in which fast rejections silently
    // increase the offered load. Both modes use exactly the same schedule.
    const start = exec.scenario.startTime + 500 * (1 + exec.vu.iterationInScenario);
    sleep(Math.max(0, start - Date.now()) / 1000);
    request('GET', '/api/events/lab/seats', null, null, allowed.wave,
      (status, body) => validMap(status, body) || (status === 429 && body.code === 'queue_full'));
    return;
  }
  if (profile === 'browse') {
    if (i % 2) request('GET', '/api/events/lab/seats', null, null, allowed.browse, validMap);
    else request('GET', '/api/events', null, null, allowed.browse, validCatalog);
    return;
  }
  const last = profile === 'last-seat';
  const seat = last ? 'A1' : 'ABCDEFGH'[Math.floor(i / 12)] + (i % 12 + 1);
  const key = __ENV.RUN_ID + '-' + i;
  const h = request('POST', '/api/holds', key, { event_id: 'lab', seat_id: seat },
    last ? allowed.last : allowed.create,
    (status, b) => (status === 201 && b.status === 'held' && b.event_id === 'lab'
      && b.seat_id === seat && uuid.test(b.id))
      || (last && status === 409 && b.code === 'seat_taken'));
  if (last || !h) return;
  const ticket = request('POST', '/api/holds/' + h.id + '/confirm', key, null, allowed.browse,
    (status, b) => status === 200 && b.id === h.id && b.seat_id === seat && b.event_id === 'lab'
      && b.status === 'sold' && uuid.test(b.ticket_id));
  if (ticket) request('GET', '/api/tickets/' + ticket.ticket_id, null, null, allowed.browse,
    (status, b) => status === 200 && b.ticket_id === ticket.ticket_id
      && b.event_id === 'lab' && b.seat_id === seat && b.status === 'sold');
}

export function handleSummary(data) {
  const summary = { duration_ms: data.state.testRunDurationMs };
  for (const name of ['iterations', 'http_reqs', 'http_req_duration', 'http_req_failed', 'checks',
    'ok', 'created', 'taken', 'rejected', 'network_errors', 'server_errors',
    'success_ms', 'dropped_iterations']) {
    if (data.metrics[name]) summary[name] = data.metrics[name].values;
  }
  summary.thresholds = {};
  for (const [name, metric] of Object.entries(data.metrics)) {
    if (metric.thresholds) summary.thresholds[name] = metric.thresholds;
  }
  return { stdout: JSON.stringify(summary) + '\n' };
}
