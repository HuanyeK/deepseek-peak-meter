const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')

const root = __dirname
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8')

// Load the browser factory with a tiny module-loader shim.
const registrations = []
const sandbox = {
  window: { __ModuleLoader__: { load(registration) { registrations.push(registration) } } },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
}
vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: 'client.js' })
assert.equal(registrations.length, 1, 'one browser module registration')
assert.equal(registrations[0].id, '@local/deepseek-peak-meter')

const reactStub = {
  createElement() {},
  useState() {},
  useEffect() {},
  useRef() {},
  useCallback() {},
  useId() {},
  Fragment: Symbol('Fragment'),
}
const reactDomStub = { createPortal() {} }
const plugin = registrations[0].factory((specifier) => {
  if (specifier === 'react') return reactStub
  if (specifier === 'react-dom') return reactDomStub
  throw new Error(`unexpected module request: ${specifier}`)
})
assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale'])
assert.equal(typeof plugin.apply, 'function')

const I = plugin.__internal
const { zh, en } = I.locales
assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'zh and en key sets match')
const keyPrefixes = [
  'number.', 'pill.', 'status.', 'countdown.', 'day.', 'dialog.', 'period.',
  'timeline.', 'usage.', 'pricing.', 'calendar.', 'footer.', 'remaining.',
]
const usedKeys = new Set()
const implementationSource = source.slice(source.indexOf('// ---------- Pure period and calendar helpers ----------'))
for (const match of implementationSource.matchAll(/'([A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+)'/g)) {
  const key = match[1]
  if (keyPrefixes.some(prefix => key.startsWith(prefix))) usedKeys.add(key)
}
for (const key of usedKeys) {
  assert.ok(Object.hasOwn(zh, key), `zh has key ${key}`)
  assert.ok(Object.hasOwn(en, key), `en has key ${key}`)
}
for (const key of Object.keys(zh)) {
  assert.ok(usedKeys.has(key), `locale key is used: ${key}`)
}
assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(source.slice(source.indexOf('const CSS ='), source.indexOf('function apply(ctx)'))), 'CSS uses tokens, not color literals')
assert.ok(!source.includes('dsh-client-ui-primitives'), 'no Harness client primitive import')

function makeT(dict) {
  return (key, params = {}) => String(dict[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? `{${name}}`))
}
const t = makeT(zh)
const te = makeT(en)

function beijingTimestamp(dateKey, hour, minute = 0, second = 0) {
  return I.beijingTime(dateKey, hour * 60 + minute) + second * 1000
}

// A fixture covering holidays and a cross-year boundary.
const years = {
  '2026': {
    source: 'test',
    holidays: {
      '2026-01-01': '元旦',
      '2026-10-01': '国庆节',
      '2026-10-02': '国庆节',
      '2026-10-03': '国庆节',
      '2026-10-04': '国庆节',
      '2026-10-05': '国庆节',
      '2026-10-06': '国庆节',
      '2026-10-07': '国庆节',
    },
  },
  '2027': {
    source: 'test',
    holidays: {
      '2027-01-01': '元旦',
    },
  },
}

function transitionAt(now, fixture = years) {
  return I.nextTransition(now, fixture)
}

// Current fixture instant: Tuesday 2026-12-15 13:23:03 Beijing -> normal, peak at 14:00.
let now = beijingTimestamp('2026-12-15', 13, 23, 3)
let current = I.classifyNow(now, years)
assert.equal(current.dateKey, '2026-12-15')
assert.equal(current.weekday, 2)
assert.equal(current.timeText, '13:23:03')
assert.equal(current.isPeak, false)
let next = transitionAt(now)
assert.equal(next.kind, 'to-peak')
assert.equal(next.at, beijingTimestamp('2026-12-15', 14))
assert.equal(next.uncertain, false)
assert.equal(I.formatCountdown(next.at - now, t), '00:36:57')

// Peak and window boundaries.
now = beijingTimestamp('2026-12-15', 10, 30)
assert.equal(I.classifyNow(now, years).isPeak, true)
next = transitionAt(now)
assert.equal(next.kind, 'to-normal')
assert.equal(next.at, beijingTimestamp('2026-12-15', 12))

now = beijingTimestamp('2026-12-15', 12, 0, 0)
assert.equal(I.classifyNow(now, years).isPeak, false)
next = transitionAt(now)
assert.equal(next.kind, 'to-peak')
assert.equal(next.at, beijingTimestamp('2026-12-15', 14))

now = beijingTimestamp('2026-12-15', 14, 0, 0)
assert.equal(I.classifyNow(now, years).isPeak, true)
next = transitionAt(now)
assert.equal(next.kind, 'to-normal')
assert.equal(next.at, beijingTimestamp('2026-12-15', 18))

now = beijingTimestamp('2026-12-15', 9, 0, 0)
assert.equal(I.classifyNow(now, years).isPeak, true)
assert.equal(transitionAt(now).at, beijingTimestamp('2026-12-15', 12))

now = beijingTimestamp('2026-12-15', 12, 30)
assert.equal(I.classifyNow(now, years).isPeak, false)
assert.equal(transitionAt(now).at, beijingTimestamp('2026-12-15', 14))

now = beijingTimestamp('2026-12-15', 18, 0, 0)
assert.equal(I.classifyNow(now, years).isPeak, false)
assert.equal(transitionAt(now).at, beijingTimestamp('2026-12-16', 9))

// Before the first peak of a workday.
now = beijingTimestamp('2026-12-15', 8, 30)
next = transitionAt(now)
assert.equal(next.kind, 'to-peak')
assert.equal(next.at, beijingTimestamp('2026-12-15', 9))

// Friday evening and weekend -> next Monday.
now = beijingTimestamp('2026-12-18', 18, 30)
next = transitionAt(now)
assert.equal(next.at, beijingTimestamp('2026-12-21', 9))
now = beijingTimestamp('2026-12-19', 10, 0)
assert.equal(I.classifyNow(now, years).isPeak, false)
assert.equal(transitionAt(now).at, beijingTimestamp('2026-12-21', 9))

// A weekday statutory holiday, including the holiday week and the first peak day after it.
now = beijingTimestamp('2026-10-01', 10, 0)
current = I.classifyNow(now, years)
assert.equal(current.isPeak, false)
assert.equal(current.isHoliday, true)
assert.equal(current.holidayName, '国庆节')
next = transitionAt(now)
assert.equal(next.kind, 'to-peak')
assert.equal(next.at, beijingTimestamp('2026-10-08', 9))

// Statutory holiday on a Friday plus New Year's Day -> next Monday.
now = beijingTimestamp('2026-12-31', 19, 0)
next = transitionAt(now)
assert.equal(next.at, beijingTimestamp('2027-01-04', 9))
assert.equal(next.uncertain, false)

// Missing calendar year degrades to the weekday rule and flags uncertainty.
now = beijingTimestamp('2028-01-03', 10, 0)
current = I.classifyNow(now, {})
assert.equal(current.isPeak, true)
assert.equal(current.holidayKnown, false)
next = transitionAt(now, {})
assert.equal(next.kind, 'to-normal')
assert.equal(next.uncertain, true)

// Pricing math: price table uses CNY per million tokens, normal = peak / 2.
const oneMillionEach = {
  uncachedInputTokens: 1_000_000,
  cacheReadTokens: 1_000_000,
  cacheWriteTokens: 0,
  outputTokens: 1_000_000,
}
assert.ok(Math.abs(I.costOfBuckets(oneMillionEach, 'deepseek-flash', true) - 10.04) < 1e-12)
assert.ok(Math.abs(I.costOfBuckets(oneMillionEach, 'deepseek-flash', false) - 5.02) < 1e-12)
assert.ok(Math.abs(I.costOfBuckets(oneMillionEach, 'deepseek-v4-pro', true) - 36.3) < 1e-12)
assert.ok(Math.abs(I.costOfBuckets(oneMillionEach, 'deepseek-v4-pro', false) - 18.15) < 1e-12)
assert.equal(I.modelKindOf('deepseek-v4-pro'), 'pro')
assert.equal(I.modelKindOf('deepseek-flash'), 'flash')
assert.equal(I.modelKindOf('unknown-provider/model'), null)
assert.equal(I.modelKindOf('constructor'), null)
assert.equal(I.modelKindOf('__proto__'), null)
assert.equal(I.priceFor('unknown-provider/model', true), null)
assert.equal(I.priceFor('toString', true), null)
assert.equal(I.costOfBuckets(oneMillionEach, 'unknown-provider/model', true), null)

const normalized = I.normalizeCalendarPayload({
  ok: true,
  fetchedAt: '2026-12-15T05:00:00.000Z',
  staleYears: ['2026', 'not-a-year'],
  years: {
    '2026': {
      source: 'test',
      fetchedAt: '2026-12-15T05:00:00.000Z',
      holidays: { '2026-01-01': '元旦' },
    },
  },
})
assert.equal(normalized.years['2026'].holidays['2026-01-01'], '元旦')
assert.equal(normalized.years['2026'].fetchedAt, '2026-12-15T05:00:00.000Z')
assert.deepEqual(Array.from(normalized.staleYears), ['2026'])

// One-second bucket rates and negative-delta guard.
const previous = { uncachedInputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 500 }
const currentUsage = { uncachedInputTokens: 1100, cacheReadTokens: 2400, cacheWriteTokens: 0, outputTokens: 800 }
let sample = I.rateSample(previous, currentUsage, 1)
assert.deepEqual(JSON.parse(JSON.stringify(sample)), {
  uncachedInputTokens: 100,
  cacheReadTokens: 400,
  cacheWriteTokens: 0,
  outputTokens: 300,
})
assert.equal(I.totalTokens(sample), 800)
assert.deepEqual(JSON.parse(JSON.stringify(I.rateSample(currentUsage, previous, 1))), {
  uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
})
assert.equal(I.rateSample(null, currentUsage, 1), null)

// History cap and average.
let history = []
for (let index = 0; index < 65; index += 1) {
  history = I.appendSample(history, { uncachedInputTokens: index, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 })
}
assert.equal(history.length, 60)
assert.equal(history[0].uncachedInputTokens, 5)
assert.equal(history[59].uncachedInputTokens, 64)
assert.equal(I.averageSamples(history).uncachedInputTokens, (5 + 64) / 2)
assert.equal(I.averageSamples([]), null)

// Display formatting.
assert.equal(I.formatTokenRate(1234, t), '1.2K')
assert.equal(I.formatTokenRate(3.14159, t), '3.1')
assert.equal(I.formatTokenRate(42.4, t), '42')
assert.equal(I.formatTokenCount(12345), '12.3K')
assert.equal(I.formatCny(0), '0')
assert.equal(I.formatCny(0.000123), '0.000123')
assert.equal(I.formatCny(12.345), '12.35')
assert.equal(I.formatPrice(0.04), '0.04')
assert.equal(I.formatCountdown(36 * 60 * 1000 + 12 * 1000, t), '00:36:12')
assert.equal(I.formatCountdown((86400 + 2 * 3600 + 3 * 60 + 4) * 1000, t), '1 天 02:03:04')
assert.equal(I.formatCountdown((86400 + 2 * 3600 + 3 * 60 + 4) * 1000, te), '1d 02:03:04')

// The host half's normalizers.
async function verifyHost() {
  const host = await import(pathToFileURL(path.join(root, 'index.js')).href)
  const { __internal: H } = host
  assert.equal(H.isDateKey('2026-01-01'), true)
  assert.equal(H.isDateKey('2026-02-30'), false)
  assert.equal(H.currentBeijingYear(Date.UTC(2025, 11, 31, 16, 0, 0)), 2026)
  const timor = H.normalizeTimorYear(2026, {
    code: 0,
    holiday: {
      '01-01': { holiday: true, name: '元旦' },
      '01-04': { holiday: false, name: '元旦后补班' },
    },
  })
  assert.deepEqual(timor.holidays, { '2026-01-01': '元旦' })
  const holidayCn = H.normalizeHolidayCnYear(2026, {
    year: 2026,
    papers: ['https://example.test/paper'],
    days: [
      { name: '元旦', date: '2026-01-01', isOffDay: true },
      { name: '元旦', date: '2026-01-04', isOffDay: false },
    ],
  })
  assert.deepEqual(holidayCn.holidays, { '2026-01-01': '元旦' })
  assert.deepEqual(holidayCn.papers, ['https://example.test/paper'])
  console.log('all checks passed')
}

verifyHost().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
