/**
 * Host half of @local/deepseek-peak-meter.
 *
 * All the plugin needs from the Host is a public, cached view of the Chinese
 * statutory-holiday calendar, because DeepSeek's peak windows exclude Chinese
 * legal holidays. The native browser fetch has no stable CORS route to those
 * calendars, so the Host fetches and normalizes them once per year, trying the
 * public mirrors in parallel and caching the first valid calendar.
 *
 * GET /api/deepseek-peak-meter/calendar[?year=YYYY][&refresh=1]
 *   -> { ok, timezone, years: { YYYY: { holidays, source, fetchedAt } }, missingYears, staleYears, fetchedAt }
 *
 * The route exposes public calendar data only; it reads no account, session,
 * credential, or conversation data.
 */

const ROUTE_PATH = '/api/deepseek-peak-meter/calendar'
const TIME_ZONE = 'Asia/Shanghai'
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
const YEAR_SUCCESS_TTL_MS = 12 * 60 * 60 * 1000
const YEAR_MISS_TTL_MS = 15 * 60 * 1000
const UPSTREAM_TIMEOUT_MS = 7000
const MAX_CACHED_YEARS = 8
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_DAY_RE = /^\d{2}-\d{2}$/

const CALENDAR_SOURCES = [
  { name: 'timor.tech', kind: 'timor', url: year => `https://timor.tech/api/holiday/year/${year}` },
  {
    name: 'holiday-cn',
    kind: 'holiday-cn',
    url: year => `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
  },
  {
    name: 'holiday-cn',
    kind: 'holiday-cn',
    url: year => `https://fastly.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
  },
  {
    name: 'holiday-cn',
    kind: 'holiday-cn',
    url: year => `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
  },
]

/** @type {Map<string, { expires: number, value: object | null, stale: boolean }>} */
const yearCache = new Map()
/** @type {Map<string, Promise<{ value: object | null, stale: boolean }>>} */
const inflightYears = new Map()

function isDateKey(value) {
  if (typeof value !== 'string' || !DATE_KEY_RE.test(value)) return false
  const ms = Date.parse(`${value}T00:00:00Z`)
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value
}

function currentBeijingYear(now = Date.now()) {
  return new Date(now + BEIJING_OFFSET_MS).getUTCFullYear()
}

/**
 * timor.tech year response:
 *   { code: 0, holiday: { "MM-DD": { holiday: true, name: "元旦", ... } } }
 * `holiday: true` is a day off; `holiday: false` is an adjusted workday.
 */
function normalizeTimorYear(year, data) {
  if (!data || data.code !== 0 || !data.holiday || typeof data.holiday !== 'object') {
    throw new Error('timor: unexpected year response')
  }
  const holidays = {}
  for (const [monthDay, info] of Object.entries(data.holiday)) {
    if (!info || info.holiday !== true || !MONTH_DAY_RE.test(monthDay)) continue
    const date = `${year}-${monthDay}`
    if (!isDateKey(date) || date.slice(0, 4) !== String(year)) continue
    holidays[date] = typeof info.name === 'string' && info.name ? info.name : '节假日'
  }
  return { holidays }
}

/**
 * holiday-cn year response:
 *   { year, papers: [...], days: [{ name, date, isOffDay }] }
 * `isOffDay: true` is a day off; false is an adjusted workday. Only days off
 * matter for DeepSeek's peak rule, so adjusted workdays are intentionally dropped.
 */
function normalizeHolidayCnYear(year, data) {
  if (!data || !Array.isArray(data.days)) throw new Error('holiday-cn: unexpected year response')
  const holidays = {}
  for (const day of data.days) {
    if (!day || day.isOffDay !== true || !isDateKey(day.date) || day.date.slice(0, 4) !== String(year)) continue
    holidays[day.date] = typeof day.name === 'string' && day.name ? day.name : '节假日'
  }
  return {
    holidays,
    papers: Array.isArray(data.papers) ? data.papers.filter(value => typeof value === 'string') : [],
  }
}

async function fetchJson(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        accept: 'application/json, text/plain;q=0.9',
        'user-agent': 'dsh-deepseek-peak-meter/1.0',
      },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

function trimCache() {
  while (yearCache.size > MAX_CACHED_YEARS) {
    const oldest = yearCache.keys().next().value
    if (oldest === undefined) break
    yearCache.delete(oldest)
  }
}

/**
 * Load and normalize one year of the Chinese day-off calendar.
 * Fresh successes are cached for 12 hours and misses (or stale fallbacks) for
 * 15 minutes. `force` bypasses the cache for an explicit user refresh; if every
 * mirror then fails, the last known-good cached year is retained with its
 * original `fetchedAt` so the UI does not present old data as newly fetched.
 * A cached value that had to be retained after a failed refresh stays marked
 * `stale` until a later refresh succeeds.
 * @param {number} year - Gregorian year.
 * @param {boolean} force - bypass the per-year cache.
 * @returns {Promise<{ value: { holidays: Record<string, string>, source: string, papers?: string[], fetchedAt: string } | null, stale: boolean }>}
 */
async function loadYear(year, force = false) {
  const key = String(year)
  const cached = yearCache.get(key)
  if (!force && cached !== undefined) {
    if (cached.expires > Date.now()) return { value: cached.value, stale: cached.stale }
    yearCache.delete(key)
  }
  const pending = inflightYears.get(key)
  if (pending !== undefined) return pending

  const task = (async () => {
    let value = null
    let fresh = false
    const attempts = CALENDAR_SOURCES.map(async (source) => {
      const data = await fetchJson(source.url(year))
      const normalized = source.kind === 'timor'
        ? normalizeTimorYear(year, data)
        : normalizeHolidayCnYear(year, data)
      // A year with no day off has not been published yet. timor.tech answers an
      // empty map for such years, which must not look like "no holidays".
      if (Object.keys(normalized.holidays).length === 0) throw new Error('calendar year is not published')
      return { ...normalized, source: source.name, fetchedAt: new Date().toISOString() }
    })
    try {
      value = await Promise.any(attempts)
      fresh = true
    } catch {
      // Every mirror failed or returned an unpublished year.
    }
    if (!fresh && cached && cached.value) {
      // Keep the last known-good calendar for a failed refresh. Its original
      // fetchedAt is preserved and the value remains marked stale until a later
      // refresh succeeds.
      value = cached.value
    }
    const stale = !fresh && value !== null
    yearCache.set(key, {
      expires: Date.now() + (fresh ? YEAR_SUCCESS_TTL_MS : YEAR_MISS_TTL_MS),
      value,
      stale,
    })
    trimCache()
    return { value, stale }
  })().finally(() => {
    inflightYears.delete(key)
  })
  inflightYears.set(key, task)
  return task
}

function beijingClock(ms = Date.now()) {
  const shifted = new Date(ms + BEIJING_OFFSET_MS)
  const hour = String(shifted.getUTCHours()).padStart(2, '0')
  const minute = String(shifted.getUTCMinutes()).padStart(2, '0')
  const second = String(shifted.getUTCSeconds()).padStart(2, '0')
  return `${hour}:${minute}:${second}`
}

function sendJson(req, res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  if (req.method === 'HEAD') res.end()
  else res.end(body)
}

function requestOptions(req) {
  try {
    const url = new URL(req.url || ROUTE_PATH, 'http://localhost')
    const raw = url.searchParams.get('year')
    if (raw !== null) {
      const year = Number(raw)
      if (Number.isInteger(year) && year >= 1970 && year <= 2100) {
        const refresh = url.searchParams.get('refresh')
        return { year, refresh: refresh === '1' || refresh === 'true' }
      }
    }
    const refresh = url.searchParams.get('refresh')
    return { year: currentBeijingYear(), refresh: refresh === '1' || refresh === 'true' }
  } catch {
    // Fall back to the current Beijing year.
  }
  return { year: currentBeijingYear(), refresh: false }
}

async function handleCalendar(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD')
    sendJson(req, res, 405, { ok: false, error: 'method-not-allowed' })
    return
  }
  const fetchSite = req.headers?.['sec-fetch-site']
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    sendJson(req, res, 403, { ok: false, error: 'cross-origin-forbidden' })
    return
  }

  const { year, refresh } = requestOptions(req)
  const years = {}
  const missingYears = []
  const staleYears = []
  try {
    const [currentResult, followingResult] = await Promise.all([
      loadYear(year, refresh),
      loadYear(year + 1, refresh),
    ])
    const current = currentResult.value
    const following = followingResult.value
    if (current !== null) {
      years[year] = current
      if (currentResult.stale) staleYears.push(year)
    } else {
      missingYears.push(year)
    }
    if (following !== null) {
      years[year + 1] = following
      if (followingResult.stale) staleYears.push(year + 1)
    } else {
      missingYears.push(year + 1)
    }

    const fetchedTimes = Object.values(years)
      .map(entry => Date.parse(entry.fetchedAt))
      .filter(Number.isFinite)
    const fetchedAt = fetchedTimes.length > 0
      // Conservative: the oldest included year is the least fresh data we show.
      ? new Date(Math.min(...fetchedTimes)).toISOString()
      : null
    sendJson(req, res, 200, {
      ok: current !== null,
      timezone: TIME_ZONE,
      years,
      missingYears,
      staleYears,
      fetchedAt,
    })
  } catch (error) {
    sendJson(req, res, 200, {
      ok: false,
      timezone: TIME_ZONE,
      years,
      missingYears,
      staleYears: [],
      fetchedAt: null,
      error: String(error?.message || error),
    })
  }
}

/** Host plugin entry: register the same-origin calendar read route. */
export const inject = ['webServer']

export function apply(ctx) {
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      // Public calendar data: no account or session data crosses this route.
      auth: 'anonymous',
      handler: handleCalendar,
    }),
    'deepseek-peak-meter: calendar route',
  )
}

/** Exported for diagnostics and lightweight tests; not part of the plugin contract. */
export const __internal = {
  ROUTE_PATH,
  TIME_ZONE,
  BEIJING_OFFSET_MS,
  CALENDAR_SOURCES,
  isDateKey,
  currentBeijingYear,
  normalizeTimorYear,
  normalizeHolidayCnYear,
  loadYear,
  handleCalendar,
  beijingClock,
}
