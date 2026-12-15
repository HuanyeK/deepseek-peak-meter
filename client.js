/**
 * Client half of @local/deepseek-peak-meter.
 *
 * Adds one pill to `conversation.composer.dock` below the composer. The pill
 * shows the current DeepSeek period in Beijing time, the countdown to the next
 * switch, and the session's latest one-second token/cost rate. Clicking it
 * opens a portaled detail dialog with the 24-hour period bar, a 60-second rate
 * trend, current estimated rates, and the holiday-calendar state.
 *
 * Period rule: Beijing time, Monday-Friday (excluding Chinese statutory
 * holidays), 09:00-12:00 and 14:00-18:00 are peak. All other times, including
 * weekends and holidays all day, are normal (off-peak). Normal prices are half
 * of peak prices.
 */

window.__ModuleLoader__.load({
  id: '@local/deepseek-peak-meter',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useId, useRef, useState } = React

    const NS = 'deepseekPeakMeter'
    const CALENDAR_ROUTE = '/api/deepseek-peak-meter/calendar'
    const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
    const DAY_SECONDS = 24 * 60 * 60
    const PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]]
    const TOKEN_BUCKETS = ['uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']
    const PRICING_CHECKED = '2026-12-15'
    const MAX_HISTORY = 60
    /** Peak prices in CNY per 1,000,000 tokens; normal prices are half. */
    const MODEL_PRICES = {
      flash: { cacheHit: 0.04, cacheMiss: 2, output: 8 },
      pro: { cacheHit: 0.3, cacheMiss: 9, output: 27 },
    }

    /**
     * Model ids whose prices are known for the checked pricing revision. The
     * official page says the older v4-flash aliases are still callable and are
     * billed at the current Flash prices.
     */
    const MODEL_KINDS = {
      'deepseek-flash': 'flash',
      'deepseek-v4-flash': 'flash',
      'deepseek-v4-flash-vision-exp': 'flash',
      'deepseek-v4-pro': 'pro',
    }

    /** Chinese dictionary and key-set source of truth for the two baseline locales. */
    const zh = {
      'number.thousand': '{value}K',
      'number.million': '{value}M',
      'pill.loading': '正在确认时段…',
      'pill.status.normal': '正常时段',
      'pill.status.peak': '高峰时段',
      'pill.toPeak': '{time} 后进入高峰',
      'pill.toNormal': '{time} 后进入正常',
      'pill.rate': '{tokens} tok/s',
      'pill.cost': '约 ¥{cost}/s',
      'pill.rateUnavailable': '— tok/s',
      'pill.costUnavailable': '—',
      'pill.openHint': '点击查看详情',
      'pill.ariaPrefix': 'DeepSeek 时段与每秒用量：',
      'pill.uncertainNote': '（节假日数据未确认）',
      'status.note.normal': '官方空闲时段，单价为高峰的 5 折',
      'status.note.peak': '高峰时段，按标准单价计费',
      'status.note.unknown': '节假日数据未确认，时段与费用为临时判断',
      'countdown.toPeak': '距进入高峰',
      'countdown.toNormal': '距进入正常时段',
      'day.workday': '工作日',
      'day.weekend': '周末',
      'day.holidayNamed': '节假日 · {name}',
      'day.holiday': '节假日',
      'dialog.title': 'DeepSeek 时段与每秒用量',
      'dialog.close': '关闭',
      'dialog.dateLine': '{date} · {day} · 北京时间',
      'dialog.dateOnly': '{date} · 北京时间',
      'period.peak': '高峰时段',
      'period.normal': '正常时段',
      'timeline.title': '今日 24 小时时段',
      'timeline.summary.peakDay': '09:00–12:00、14:00–18:00 为高峰，其余为正常时段',
      'timeline.summary.offDay': '全天为正常时段',
      'timeline.legend.peak': '高峰',
      'timeline.legend.normal': '正常',
      'timeline.aria': '今日 24 小时时段：{summary}',
      'usage.title': '每秒结算用量',
      'usage.current': '最近 1 秒结算',
      'usage.avgWindow': '最近 {seconds} 秒平均',
      'usage.breakdown': '未命中输入 {input} · 缓存命中 {cache} · 输出 {output}',
      'usage.sparkAria': '最近 {seconds} 秒 tokens/s 趋势',
      'usage.waiting': '等待首个用量结算',
      'usage.session': '本会话累计 {tokens} tokens · 按当前单价估算约 ¥{cost}',
      'usage.sessionNoCost': '本会话累计 {tokens} tokens（未估算费用）',
      'usage.unavailable': '当前会话未提供用量数据',
      'usage.costPending': '费用待定',
      'usage.settlementHint': '输入、缓存与输出 token 在提供方上报用量时一次性入账；长回复在结算前可能显示为 0，空闲时为 0。',
      'pricing.title': '当前估算单价',
      'pricing.meta': '元 / 百万 tokens · {model} · {period}',
      'pricing.cacheHit': '缓存命中',
      'pricing.cacheMiss': '未命中输入',
      'pricing.output': '输出',
      'pricing.periodUnconfirmed': '当前时段未确认，暂不估算费用。',
      'pricing.modelUnknown': '当前模型尚未确定，暂不估算费用。',
      'pricing.modelUnlisted': '未收录 {model} 的单价，暂不估算费用。',
      'calendar.loading': '正在获取中国法定节假日安排…',
      'calendar.ready': '{source} · 覆盖 {years} · 数据获取于 {time}',
      'calendar.unknownSource': '未知来源',
      'calendar.refresh': '刷新',
      'calendar.refreshing': '刷新中…',
      'calendar.degraded': '节假日数据暂不可用，按周一至周五判断，时段可能不准。',
      'calendar.refreshFailed': '日历刷新失败，继续使用上次获取的数据（{time}）。',
      'calendar.nextYearUnknown': '下一年节假日安排尚未取得，跨年切换时间可能不准。',
      'calendar.errorDetail': '错误：{message}',
      'calendar.noData': '节假日日历不可用',
      'footer.summary': '计费规则与来源',
      'footer.rule': '北京时间周一至周五（不含法定节假日）09:00–12:00、14:00–18:00 为高峰；其余时间（含周末、节假日全天）为正常时段。正常时段单价为高峰的一半。',
      'footer.updated': '价格与规则核对于 {date}，以 DeepSeek 官方定价页为准。',
      'remaining.days': '{days} 天 {h}:{m}:{s}',
      'remaining.hms': '{h}:{m}:{s}',
    }

    const en = {
      'number.thousand': '{value}K',
      'number.million': '{value}M',
      'pill.loading': 'Checking period…',
      'pill.status.normal': 'Normal',
      'pill.status.peak': 'Peak',
      'pill.toPeak': 'Peak in {time}',
      'pill.toNormal': 'Normal in {time}',
      'pill.rate': '{tokens} tok/s',
      'pill.cost': '≈ ¥{cost}/s',
      'pill.rateUnavailable': '— tok/s',
      'pill.costUnavailable': '—',
      'pill.openHint': 'Click for details',
      'pill.ariaPrefix': 'DeepSeek periods and per-second usage: ',
      'pill.uncertainNote': ' (holiday data unconfirmed)',
      'status.note.normal': 'Official off-peak period; prices are half of peak',
      'status.note.peak': 'Peak period; standard prices apply',
      'status.note.unknown': 'Holiday data is unconfirmed; period and cost are provisional',
      'countdown.toPeak': 'Until peak',
      'countdown.toNormal': 'Until normal',
      'day.workday': 'Workday',
      'day.weekend': 'Weekend',
      'day.holidayNamed': 'Holiday · {name}',
      'day.holiday': 'Holiday',
      'dialog.title': 'DeepSeek periods and per-second usage',
      'dialog.close': 'Close',
      'dialog.dateLine': '{date} · {day} · Beijing time',
      'dialog.dateOnly': '{date} · Beijing time',
      'period.peak': 'Peak period',
      'period.normal': 'Normal period',
      'timeline.title': 'Today, 24-hour periods',
      'timeline.summary.peakDay': 'Peak: 09:00–12:00 and 14:00–18:00; all other times are normal',
      'timeline.summary.offDay': 'Normal all day',
      'timeline.legend.peak': 'Peak',
      'timeline.legend.normal': 'Normal',
      'timeline.aria': 'Today’s 24-hour periods: {summary}',
      'usage.title': 'Settled usage per second',
      'usage.current': 'Latest 1-second settlement',
      'usage.avgWindow': 'Last {seconds}s average',
      'usage.breakdown': 'Cache-miss input {input} · Cache hit {cache} · Output {output}',
      'usage.sparkAria': 'Tokens per second over the last {seconds} seconds',
      'usage.waiting': 'Waiting for the first usage settlement',
      'usage.session': 'This session: {tokens} tokens · about ¥{cost} at current prices',
      'usage.sessionNoCost': 'This session: {tokens} tokens (cost not estimated)',
      'usage.unavailable': 'This session does not expose token usage',
      'usage.costPending': 'Cost pending',
      'usage.settlementHint': 'Input, cache, and output tokens post when the provider reports usage; a long reply may show 0 until settlement, and idle time is 0.',
      'pricing.title': 'Current estimated rates',
      'pricing.meta': 'CNY / million tokens · {model} · {period}',
      'pricing.cacheHit': 'Cache hit',
      'pricing.cacheMiss': 'Cache-miss input',
      'pricing.output': 'Output',
      'pricing.periodUnconfirmed': 'The current period is unconfirmed, so costs are not estimated.',
      'pricing.modelUnknown': 'The current model is not known yet, so costs are not estimated.',
      'pricing.modelUnlisted': 'No rate is listed for {model}, so costs are not estimated.',
      'calendar.loading': 'Fetching Chinese statutory holiday dates…',
      'calendar.ready': '{source} · covers {years} · data fetched {time}',
      'calendar.unknownSource': 'Unknown source',
      'calendar.refresh': 'Refresh',
      'calendar.refreshing': 'Refreshing…',
      'calendar.degraded': 'Holiday data is unavailable; periods fall back to Monday–Friday and may be inaccurate.',
      'calendar.refreshFailed': 'Calendar refresh failed; continuing with the last fetched data ({time}).',
      'calendar.nextYearUnknown': 'Next year’s holiday schedule is unavailable, so the countdown across New Year may be inaccurate.',
      'calendar.errorDetail': 'Error: {message}',
      'calendar.noData': 'Holiday calendar unavailable',
      'footer.summary': 'Billing rules and sources',
      'footer.rule': 'Beijing time, Monday–Friday (excluding Chinese statutory holidays), 09:00–12:00 and 14:00–18:00 are peak; all other times, including weekends and holidays all day, are normal. Normal prices are half of peak.',
      'footer.updated': 'Prices and rules checked {date}; the official DeepSeek pricing page is authoritative.',
      'remaining.days': '{days}d {h}:{m}:{s}',
      'remaining.hms': '{h}:{m}:{s}',
    }

    // ---------- Pure period and calendar helpers ----------

    function pad2(value) {
      return String(value).padStart(2, '0')
    }

    function emptyBuckets() {
      return {
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      }
    }

    /** Split a Unix-ms instant into China Standard Time calendar fields (UTC+8, no DST). */
    function beijingParts(ms) {
      const shifted = new Date(ms + BEIJING_OFFSET_MS)
      const year = shifted.getUTCFullYear()
      const month = shifted.getUTCMonth() + 1
      const day = shifted.getUTCDate()
      const hour = shifted.getUTCHours()
      const minute = shifted.getUTCMinutes()
      const second = shifted.getUTCSeconds()
      const dateKey = `${year}-${pad2(month)}-${pad2(day)}`
      return {
        year,
        month,
        day,
        weekday: shifted.getUTCDay(),
        dateKey,
        hour,
        minute,
        second,
        minuteOfDay: hour * 60 + minute,
        secondOfDay: hour * 3600 + minute * 60 + second,
        timeText: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
        dateTimeText: `${dateKey} ${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
      }
    }

    function weekdayOf(dateKey) {
      const [year, month, day] = dateKey.split('-').map(Number)
      return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
    }

    function dateKeyAfter(dateKey, days) {
      const [year, month, day] = dateKey.split('-').map(Number)
      return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10)
    }

    /** Unix ms of a Beijing wall-clock time on a YYYY-MM-DD date. */
    function beijingTime(dateKey, minuteOfDay) {
      const [year, month, day] = dateKey.split('-').map(Number)
      return Date.UTC(year, month - 1, day, 0, minuteOfDay) - BEIJING_OFFSET_MS
    }

    function normalizeCalendarPayload(payload) {
      const years = {}
      if (payload && payload.years && typeof payload.years === 'object') {
        for (const [year, entry] of Object.entries(payload.years)) {
          if (!entry || typeof entry !== 'object' || !entry.holidays || typeof entry.holidays !== 'object') continue
          const holidays = {}
          for (const [date, name] of Object.entries(entry.holidays)) {
            if (typeof date === 'string' && date.length === 10) {
              holidays[date] = typeof name === 'string' ? name : ''
            }
          }
          years[year] = {
            holidays,
            source: typeof entry.source === 'string' ? entry.source : '',
            fetchedAt: typeof entry.fetchedAt === 'string' ? entry.fetchedAt : null,
          }
        }
      }
      return {
        years,
        fetchedAt: payload && typeof payload.fetchedAt === 'string' ? payload.fetchedAt : null,
        error: payload && typeof payload.error === 'string' ? payload.error : null,
        staleYears: payload && Array.isArray(payload.staleYears)
          ? payload.staleYears.filter(value => Number.isFinite(Number(value)))
          : [],
      }
    }

    /**
     * Classify one Beijing calendar date. A year missing from the calendar map
     * falls back to the weekday rule and reports `holidayKnown: false`.
     */
    function classifyDateKey(dateKey, years) {
      const yearKey = dateKey.slice(0, 4)
      const yearData = years ? years[yearKey] : undefined
      const holidays = yearData ? yearData.holidays : null
      const holidayKnown = Boolean(yearData)
      const holidayPresent = holidayKnown
        && holidays !== null
        && Object.prototype.hasOwnProperty.call(holidays, dateKey)
      const holidayName = holidayPresent ? (holidays[dateKey] || '') : ''
      const weekday = weekdayOf(dateKey)
      const isWeekend = weekday === 0 || weekday === 6
      return {
        dateKey,
        year: Number(yearKey),
        weekday,
        isWeekend,
        isHoliday: holidayPresent,
        holidayName,
        holidayKnown,
        // Official rule: only Mon-Fri that are not statutory holidays are peak days.
        isPeakDay: !isWeekend && !holidayPresent,
      }
    }

    function classifyNow(now, years) {
      const parts = beijingParts(now)
      const day = classifyDateKey(parts.dateKey, years)
      const inPeakWindow = PEAK_WINDOWS.some(([start, end]) => (
        parts.minuteOfDay >= start && parts.minuteOfDay < end
      ))
      return { ...parts, ...day, inPeakWindow, isPeak: day.isPeakDay && inPeakWindow }
    }

    function nextPeakDayAfter(dateKey, years) {
      for (let offset = 1; offset <= 370; offset += 1) {
        const candidate = dateKeyAfter(dateKey, offset)
        const day = classifyDateKey(candidate, years)
        if (day.isPeakDay) return { dateKey: candidate, uncertain: !day.holidayKnown }
      }
      return null
    }

    /**
     * The next moment the period flips, strictly after `now`.
     * kind 'to-peak' means the current period is normal; 'to-normal' means peak.
     */
    function nextTransition(now, years) {
      const info = classifyNow(now, years)
      const seconds = info.secondOfDay
      const uncertainToday = !info.holidayKnown

      if (info.isPeak) {
        const endMinute = seconds < 12 * 3600 ? 12 * 60 : 18 * 60
        return {
          at: beijingTime(info.dateKey, endMinute),
          kind: 'to-normal',
          uncertain: uncertainToday,
        }
      }

      if (info.isPeakDay) {
        if (seconds < 9 * 3600) {
          return {
            at: beijingTime(info.dateKey, 9 * 60),
            kind: 'to-peak',
            uncertain: uncertainToday,
          }
        }
        // 12:00-14:00 is the normal gap between the two peak windows.
        if (seconds >= 12 * 3600 && seconds < 14 * 3600) {
          return {
            at: beijingTime(info.dateKey, 14 * 60),
            kind: 'to-peak',
            uncertain: uncertainToday,
          }
        }
      }

      const nextPeakDay = nextPeakDayAfter(info.dateKey, years)
      if (nextPeakDay === null) return null
      return {
        at: beijingTime(nextPeakDay.dateKey, 9 * 60),
        kind: 'to-peak',
        uncertain: nextPeakDay.uncertain,
      }
    }

    // ---------- Pure usage and formatting helpers ----------

    function totalTokens(buckets) {
      if (!buckets) return 0
      return TOKEN_BUCKETS.reduce((sum, key) => sum + (Number(buckets[key]) || 0), 0)
    }

    /** Latest-one-second bucket rates from two cumulative usage snapshots. */
    function rateSample(previous, current, elapsedSeconds) {
      if (!previous || !current) return null
      const seconds = Math.max(Number(elapsedSeconds) || 0, 0.001)
      const sample = emptyBuckets()
      let decreased = false
      for (const key of TOKEN_BUCKETS) {
        const beforeValue = Number(previous[key])
        const afterValue = Number(current[key])
        const before = Number.isFinite(beforeValue) ? beforeValue : 0
        const after = Number.isFinite(afterValue) ? afterValue : 0
        const delta = after - before
        if (delta < 0) decreased = true
        sample[key] = delta > 0 ? delta / seconds : 0
      }
      // A decrease means the session log was replaced or rewound; do not show a
      // negative rate or charge that observation to this tick.
      return decreased ? emptyBuckets() : sample
    }

    function appendSample(history, sample) {
      if (sample === null || sample === undefined) return history
      return history.length >= MAX_HISTORY
        ? history.slice(1).concat([sample])
        : history.concat([sample])
    }

    function averageSamples(history) {
      if (!history || history.length === 0) return null
      const totals = emptyBuckets()
      for (const sample of history) {
        for (const key of TOKEN_BUCKETS) totals[key] += Number(sample[key]) || 0
      }
      for (const key of TOKEN_BUCKETS) totals[key] /= history.length
      return totals
    }

    function modelKindOf(modelId) {
      if (typeof modelId !== 'string') return null
      const key = modelId.trim().toLowerCase()
      return Object.prototype.hasOwnProperty.call(MODEL_KINDS, key) ? MODEL_KINDS[key] : null
    }

    function priceFor(modelId, isPeak) {
      const kind = modelKindOf(modelId)
      if (kind === null) return null
      const base = MODEL_PRICES[kind]
      const factor = isPeak ? 1 : 0.5
      return {
        cacheHit: base.cacheHit * factor,
        cacheMiss: base.cacheMiss * factor,
        output: base.output * factor,
      }
    }

    function costOfBuckets(buckets, modelId, isPeak) {
      if (!buckets) return null
      const price = priceFor(modelId, isPeak)
      if (price === null) return null
      const cacheRead = Math.max(0, Number(buckets.cacheReadTokens) || 0)
      const cacheWrite = Math.max(0, Number(buckets.cacheWriteTokens) || 0)
      const uncachedInput = Math.max(0, Number(buckets.uncachedInputTokens) || 0)
      const output = Math.max(0, Number(buckets.outputTokens) || 0)
      return (
        cacheRead * price.cacheHit
        + (uncachedInput + cacheWrite) * price.cacheMiss
        + output * price.output
      ) / 1_000_000
    }

    function compactNumber(value) {
      return value >= 100
        ? String(Math.round(value))
        : String(Math.round(value * 10) / 10)
    }

    function formatTokenRate(value, t) {
      const safe = Number.isFinite(value) && value > 0 ? value : 0
      if (safe >= 1_000_000) return t('number.million', { value: compactNumber(safe / 1_000_000) })
      if (safe >= 1_000) return t('number.thousand', { value: compactNumber(safe / 1_000) })
      return safe >= 10 ? String(Math.round(safe)) : String(Math.round(safe * 10) / 10)
    }

    function formatTokenCount(value) {
      const safe = Number.isFinite(value) && value > 0 ? value : 0
      if (safe >= 1_000_000) return `${compactNumber(safe / 1_000_000)}M`
      if (safe >= 1_000) return `${compactNumber(safe / 1_000)}K`
      return String(Math.round(safe))
    }

    /** Display a CNY amount without losing tiny per-second rates to rounding. */
    function formatCny(value) {
      if (!Number.isFinite(value) || value <= 0) return '0'
      const digits = value >= 1 ? 2 : value >= 0.01 ? 4 : value >= 0.0001 ? 6 : 8
      let fixed = value.toFixed(digits)
      if (digits > 2) fixed = fixed.replace(/0+$/, '').replace(/\.$/, '')
      return fixed || '0'
    }

    function formatPrice(value) {
      if (!Number.isFinite(value)) return '—'
      return String(Number(value.toFixed(2)))
    }

    function formatCountdown(ms, t) {
      const total = Math.max(0, Math.ceil(Number(ms) / 1000))
      const days = Math.floor(total / 86_400)
      const hours = Math.floor((total % 86_400) / 3_600)
      const minutes = Math.floor((total % 3_600) / 60)
      const seconds = total % 60
      if (days > 0) {
        return t('remaining.days', {
          days,
          h: pad2(hours),
          m: pad2(minutes),
          s: pad2(seconds),
        })
      }
      return t('remaining.hms', { h: pad2(hours), m: pad2(minutes), s: pad2(seconds) })
    }

    // ---------- Calendar loading ----------

    function useCalendar() {
      const [state, setState] = useState({
        phase: 'loading',
        years: {},
        fetchedAt: null,
        error: null,
        staleYears: [],
        refreshing: false,
      })
      const [reloadToken, setReloadToken] = useState({ count: 0, force: false })

      const refresh = useCallback(() => {
        setState(previous => ({ ...previous, refreshing: true }))
        setReloadToken(value => ({ count: value.count + 1, force: true }))
      }, [])

      useEffect(() => {
        let cancelled = false
        let retryTimer = null
        let forceNext = reloadToken.force
        const controller = new AbortController()

        function schedule(delay) {
          if (cancelled) return
          retryTimer = setTimeout(() => { void load() }, delay)
        }

        async function load() {
          const force = forceNext
          forceNext = false
          try {
            const response = await fetch(force ? `${CALENDAR_ROUTE}?refresh=1` : CALENDAR_ROUTE, {
              signal: controller.signal,
              cache: 'no-store',
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const payload = await response.json()
            if (cancelled) return
            const normalized = normalizeCalendarPayload(payload)
            setState({
              phase: 'ready',
              years: normalized.years,
              fetchedAt: normalized.fetchedAt,
              error: normalized.error,
              staleYears: normalized.staleYears,
              refreshing: false,
            })
            const currentYear = beijingParts(Date.now()).year
            const currentKnown = Boolean(normalized.years[String(currentYear)])
            const retrySoon = normalized.staleYears.length > 0
              || !currentKnown
              || normalized.error !== null
            schedule(retrySoon ? 5 * 60 * 1000 : 6 * 60 * 60 * 1000)
          } catch (error) {
            if (cancelled || (error && error.name === 'AbortError')) return
            setState(previous => ({
              ...previous,
              phase: 'ready',
              error: String((error && error.message) || error),
              refreshing: false,
            }))
            schedule(5 * 60 * 1000)
          }
        }

        void load()
        return () => {
          cancelled = true
          controller.abort()
          if (retryTimer !== null) clearTimeout(retryTimer)
        }
      }, [reloadToken])

      return { state, refresh }
    }

    // ---------- Rendering helpers ----------

    function ClockGlyph(props) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        className: props.className || 'dppm-icon',
        'data-state': props.state,
        'aria-hidden': true,
        focusable: 'false',
      },
      h('circle', {
        cx: 8,
        cy: 8,
        r: 6.25,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
      }),
      h('path', {
        d: 'M8 4.5V8l2.5 1.5',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    function CloseGlyph() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        'aria-hidden': true,
        focusable: 'false',
      }, h('path', {
        d: 'M3.5 3.5l9 9M12.5 3.5l-9 9',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
      }))
    }

    function Dot(props) {
      return h('span', {
        className: `dppm-dot${props.className ? ` ${props.className}` : ''}`,
        'data-state': props.state,
        'aria-hidden': true,
      })
    }

    function Separator() {
      return h('span', { className: 'dppm-sep', 'aria-hidden': true }, '·')
    }

    // ---------- Component ----------

    function PeakMeter(props) {
      const { useProjection, t, sessionId } = props
      const usage = useProjection('tokenUsage')
      const selection = useProjection('modelSelection')
      const { state: calendarState, refresh: refreshCalendar } = useCalendar()

      const [open, setOpen] = useState(false)
      const [sampleState, setSampleState] = useState(() => ({
        sessionId,
        now: Date.now(),
        samples: [],
      }))
      const usageRef = useRef(usage)
      const rootRef = useRef(null)
      const panelRef = useRef(null)
      const triggerRef = useRef(null)
      const idBase = useId().replace(/[^\w-]/g, '')
      const anchorName = `--dppm-${idBase}`
      const panelId = `dppm-panel-${idBase}`

      useEffect(() => {
        usageRef.current = usage
      }, [usage])

      // One sample per second from the cumulative provider-usage projection.
      // Restarting on session switch gives the new session a clean baseline.
      useEffect(() => {
        let previous = usageRef.current ?? null
        let previousAt = Date.now()
        let hiddenSinceLastVisible = false
        setSampleState({ sessionId, now: previousAt, samples: [] })
        function onVisibilityChange() {
          if (document.visibilityState === 'visible') {
            hiddenSinceLastVisible = false
            const resumeAt = Date.now()
            previous = usageRef.current ?? null
            previousAt = resumeAt
            setSampleState({ sessionId, now: resumeAt, samples: [] })
          }
        }
        const timer = setInterval(() => {
          const tickAt = Date.now()
          const current = usageRef.current ?? null
          // Background tabs throttle timers. Do not turn a hidden span or a
          // throttled gap into a fake "one second" sample: clear the short trend
          // window and start a fresh baseline instead.
          if (document.visibilityState !== 'visible') {
            hiddenSinceLastVisible = true
            previous = current
            previousAt = tickAt
            return
          }
          if (hiddenSinceLastVisible) {
            hiddenSinceLastVisible = false
            previous = current
            previousAt = tickAt
            setSampleState({ sessionId, now: tickAt, samples: [] })
            return
          }
          const elapsed = Math.max((tickAt - previousAt) / 1000, 0.001)
          if (elapsed > 2) {
            previous = current
            previousAt = tickAt
            setSampleState({ sessionId, now: tickAt, samples: [] })
            return
          }
          const sample = rateSample(previous, current, elapsed)
          previous = current
          previousAt = tickAt
          setSampleState(prev => ({
            sessionId,
            now: tickAt,
            samples: appendSample(prev.samples, sample),
          }))
        }, 1000)
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => {
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisibilityChange)
        }
      }, [sessionId])

      // Move keyboard focus into the portaled dialog when it opens.
      useEffect(() => {
        if (!open) return
        const panel = panelRef.current
        if (panel !== null) panel.focus({ preventScroll: true })
      }, [open])

      // Escape and outside pointer/click dismiss the portaled panel.
      useEffect(() => {
        if (!open) return undefined
        function isOutside(target) {
          if (!(target instanceof Node)) return true
          const inRoot = rootRef.current !== null && rootRef.current.contains(target)
          const inPanel = panelRef.current !== null && panelRef.current.contains(target)
          return !inRoot && !inPanel
        }
        function onKeyDown(event) {
          if (event.key !== 'Escape' || event.isComposing) return
          const target = event.target
          const focusInPanel = target instanceof Node
            && panelRef.current !== null
            && panelRef.current.contains(target)
          const focusInRoot = target instanceof Node
            && rootRef.current !== null
            && rootRef.current.contains(target)
          if (!focusInPanel && !focusInRoot) return
          event.preventDefault()
          event.stopPropagation()
          setOpen(false)
          if (focusInPanel) {
            const trigger = triggerRef.current
            if (trigger !== null) trigger.focus({ preventScroll: true })
          }
        }
        function onPointerDown(event) {
          if (isOutside(event.target)) setOpen(false)
        }
        function onClick(event) {
          if (isOutside(event.target)) setOpen(false)
        }
        document.addEventListener('keydown', onKeyDown, true)
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('click', onClick, true)
        return () => {
          document.removeEventListener('keydown', onKeyDown, true)
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('click', onClick, true)
        }
      }, [open])

      const liveState = sampleState.sessionId === sessionId
      const now = liveState ? sampleState.now : Date.now()
      const samples = liveState ? sampleState.samples : []
      const years = calendarState.years || {}
      const calendarLoading = calendarState.phase === 'loading'
      const parts = beijingParts(now)
      const classification = classifyNow(now, years)
      const transition = calendarLoading ? null : nextTransition(now, years)
      // Weekends are unconditionally normal under the pricing rule, so they do
      // not need the holiday calendar to confirm the current period. Weekdays do.
      const currentPeriodUncertain = !calendarLoading
        && !classification.isWeekend
        && !classification.holidayKnown
      const periodKnown = !calendarLoading
        && (classification.isWeekend || classification.holidayKnown)
      const statusUncertain = !calendarLoading
        && (currentPeriodUncertain || Boolean(transition && transition.uncertain))
      const modelId = (selection && selection.next && selection.next.model)
        || (selection && selection.lastUsed && selection.lastUsed.model)
        || null
      const currentPrice = priceFor(modelId, classification.isPeak)
      const costAvailable = periodKnown && currentPrice !== null
      const latestSample = samples.length > 0 ? samples[samples.length - 1] : null
      const latestTokens = latestSample ? totalTokens(latestSample) : null
      const latestCost = latestSample && costAvailable
        ? costOfBuckets(latestSample, modelId, classification.isPeak)
        : null
      const status = calendarLoading ? 'loading' : classification.isPeak ? 'peak' : 'normal'
      const pillStatus = calendarLoading
        ? t('pill.loading')
        : t(classification.isPeak ? 'pill.status.peak' : 'pill.status.normal')
      const countdownText = transition
        ? formatCountdown(Math.max(0, transition.at - now), t)
        : null
      const pillCountdown = !calendarLoading && transition && countdownText
        ? t(transition.kind === 'to-peak' ? 'pill.toPeak' : 'pill.toNormal', { time: countdownText })
        : null
      const rateText = latestSample
        ? t('pill.rate', { tokens: formatTokenRate(latestTokens, t) })
        : t('pill.rateUnavailable')
      const costText = latestCost !== null
        ? t('pill.cost', { cost: formatCny(latestCost) })
        : t('pill.costUnavailable')

      const ariaParts = []
      if (calendarLoading) {
        ariaParts.push(t('pill.loading'))
      } else {
        ariaParts.push(pillStatus)
        if (pillCountdown) ariaParts.push(pillCountdown)
        if (statusUncertain) ariaParts.push(t('pill.uncertainNote'))
      }
      ariaParts.push(rateText, costText)
      const ariaLabel = t('pill.ariaPrefix') + ariaParts.join(' · ')

      function renderPanel() {
        const dayText = classification.isHoliday
          ? (classification.holidayName
              ? t('day.holidayNamed', { name: classification.holidayName })
              : t('day.holiday'))
          : classification.isWeekend
            ? t('day.weekend')
            : t('day.workday')
        const statusTitle = status === 'peak'
          ? t('period.peak')
          : status === 'normal'
            ? t('period.normal')
            : t('pill.loading')
        const statusNote = calendarLoading
          ? t('calendar.loading')
          : periodKnown
            ? t(classification.isPeak ? 'status.note.peak' : 'status.note.normal')
            : t('status.note.unknown')

        const yearKeys = Object.keys(years).sort()
        const coverage = yearKeys.length > 0 ? yearKeys.join(' / ') : '—'
        const sourceText = Array.from(new Set(
          Object.values(years).map(entry => entry.source).filter(Boolean),
        )).join(' / ') || t('calendar.unknownSource')
        const fetchedAtMs = calendarState.fetchedAt ? Date.parse(calendarState.fetchedAt) : NaN
        const fetchedTime = Number.isFinite(fetchedAtMs)
          ? beijingParts(fetchedAtMs).dateTimeText
          : '—'

        const warnings = []
        if (!calendarLoading) {
          const currentKnown = Boolean(years[parts.year])
          const hasStale = calendarState.staleYears.length > 0
          if (calendarState.error || hasStale) {
            warnings.push(t('calendar.refreshFailed', { time: fetchedTime }))
          }
          if (!currentKnown) {
            warnings.push(t('calendar.degraded'))
            if (calendarState.error && !hasStale) {
              warnings.push(t('calendar.errorDetail', { message: String(calendarState.error) }))
            }
          }
          if (transition && transition.uncertain) {
            warnings.push(t('calendar.nextYearUnknown'))
          }
        }

        const segments = classification.isPeakDay
          ? [
              { from: 0, to: 9 * 60, state: 'normal' },
              { from: 9 * 60, to: 12 * 60, state: 'peak' },
              { from: 12 * 60, to: 14 * 60, state: 'normal' },
              { from: 14 * 60, to: 18 * 60, state: 'peak' },
              { from: 18 * 60, to: 24 * 60, state: 'normal' },
            ]
          : [{ from: 0, to: 24 * 60, state: 'normal' }]
        const timelineSummary = t(classification.isPeakDay
          ? 'timeline.summary.peakDay'
          : 'timeline.summary.offDay')
        const markerLeft = `${Math.min(100, Math.max(0, ((parts.minuteOfDay + parts.second / 60) / 1440) * 100))}%`

        const average = averageSamples(samples)
        const averageTokens = average ? totalTokens(average) : null
        const averageCost = average && costAvailable
          ? costOfBuckets(average, modelId, classification.isPeak)
          : null
        const sessionTokens = usage ? totalTokens(usage) : null
        const sessionCost = usage && costAvailable
          ? costOfBuckets(usage, modelId, classification.isPeak)
          : null
        const sampleSeconds = Math.max(1, samples.length)

        const historyTotals = samples.slice(-MAX_HISTORY).map(totalTokens)
        const maxHistory = historyTotals.reduce((maximum, value) => Math.max(maximum, value), 0)
        const leadingSlots = Math.max(0, MAX_HISTORY - historyTotals.length)
        const sparkBars = []
        for (let index = 0; index < MAX_HISTORY; index += 1) {
          const historyIndex = index - leadingSlots
          const value = historyIndex >= 0 ? historyTotals[historyIndex] : 0
          const height = value > 0 && maxHistory > 0
            ? Math.max(2, Math.round((value / maxHistory) * 100))
            : 0
          sparkBars.push(h('span', {
            key: index,
            className: 'dppm-sparkCol',
          }, h('span', {
            className: 'dppm-sparkFill',
            style: { height: `${height}%` },
          })))
        }

        const priceCells = currentPrice
          ? [
              ['pricing.cacheHit', currentPrice.cacheHit],
              ['pricing.cacheMiss', currentPrice.cacheMiss],
              ['pricing.output', currentPrice.output],
            ].map(([key, value]) => h('div', { key, className: 'dppm-priceCell' },
              h('span', { className: 'dppm-priceLabel' }, t(key)),
              h('span', { className: 'dppm-priceValue' }, `¥${formatPrice(value)}`),
            ))
          : []

        const hasRate = latestSample !== null
        const usageBody = hasRate
          ? [
              h('div', { key: 'main', className: 'dppm-rateRow' },
                h('span', { className: 'dppm-rateMain' }, rateText),
                h('span', { className: 'dppm-rateCost' }, latestCost !== null
                  ? t('pill.cost', { cost: formatCny(latestCost) })
                  : t('usage.costPending')),
              ),
              h('p', { key: 'caption', className: 'dppm-caption' }, t('usage.current')),
              h('p', { key: 'breakdown', className: 'dppm-caption' },
                t('usage.breakdown', {
                  input: formatTokenRate(
                    Math.max(0, Number(latestSample.uncachedInputTokens) || 0)
                      + Math.max(0, Number(latestSample.cacheWriteTokens) || 0),
                    t,
                  ),
                  cache: formatTokenRate(latestSample.cacheReadTokens, t),
                  output: formatTokenRate(latestSample.outputTokens, t),
                })),
              h('div', { key: 'avg', className: 'dppm-avgRow' },
                h('span', { className: 'dppm-caption' }, t('usage.avgWindow', { seconds: sampleSeconds })),
                h('span', { className: 'dppm-avgValue' },
                  t('pill.rate', { tokens: formatTokenRate(averageTokens, t) })
                  + (averageCost !== null
                    ? ` · ${t('pill.cost', { cost: formatCny(averageCost) })}`
                    : '')),
              ),
              h('div', {
                key: 'spark',
                className: 'dppm-spark',
                role: 'img',
                'aria-label': t('usage.sparkAria', { seconds: sampleSeconds }),
              }, sparkBars),
            ]
          : [
              h('p', { key: 'waiting', className: 'dppm-caption dppm-waiting' }, t('usage.waiting')),
            ]

        const sessionLine = usage
          ? sessionCost !== null
            ? t('usage.session', {
                tokens: formatTokenCount(sessionTokens),
                cost: formatCny(sessionCost),
              })
            : t('usage.sessionNoCost', { tokens: formatTokenCount(sessionTokens) })
          : t('usage.unavailable')

        const calendarLine = calendarLoading
          ? t('calendar.loading')
          : yearKeys.length > 0
            ? t('calendar.ready', { source: sourceText, years: coverage, time: fetchedTime })
            : t('calendar.noData')

        return h('div', {
          ref: panelRef,
          id: panelId,
          className: 'dppm-panel',
          role: 'dialog',
          'aria-label': t('dialog.title'),
          tabIndex: -1,
          style: { positionAnchor: anchorName },
        },
        h('div', { className: 'dppm-head' },
          h('div', { className: 'dppm-title' },
            h(ClockGlyph, { className: 'dppm-icon', state: status }),
            h('span', { className: 'dppm-titleText' }, t('dialog.title')),
          ),
          h('button', {
            type: 'button',
            className: 'dppm-iconButton',
            'aria-label': t('dialog.close'),
            onClick: () => {
              setOpen(false)
              const trigger = triggerRef.current
              if (trigger !== null) trigger.focus({ preventScroll: true })
            },
          }, h(CloseGlyph)),
        ),
        h('div', { className: 'dppm-hero' },
          h('span', { className: 'dppm-state', 'data-state': status },
            h(Dot, { state: status }),
            statusTitle,
            statusUncertain
              ? h('span', {
                  className: 'dppm-uncertainMark',
                  title: t('pill.uncertainNote'),
                  'aria-hidden': true,
                }, '?')
              : null,
          ),
          h('span', { className: 'dppm-clock' }, parts.timeText),
        ),
        h('p', { className: 'dppm-caption' },
          calendarLoading
            ? t('dialog.dateOnly', { date: parts.dateKey })
            : t('dialog.dateLine', { date: parts.dateKey, day: dayText }),
        ),
        h('p', { className: 'dppm-caption' }, statusNote),
        warnings.length > 0
          ? h('div', { className: 'dppm-warnings dppm-warningsTop', role: 'status' },
              warnings.map((warning, index) => h('p', {
                key: index,
                className: 'dppm-warning',
              }, warning)))
          : null,
        calendarLoading
          ? null
          : h('div', { className: 'dppm-countdown' },
              h('span', null, t(transition && transition.kind === 'to-normal'
                ? 'countdown.toNormal'
                : 'countdown.toPeak')),
              h('strong', null, countdownText || '—'),
            ),
        calendarLoading
          ? null
          : h('div', { className: 'dppm-section' },
              h('div', { className: 'dppm-sectionHead' }, t('timeline.title')),
              h('div', { className: 'dppm-timelineWrap' },
                h('div', {
                  className: 'dppm-timelineBar',
                  role: 'img',
                  'aria-label': t('timeline.aria', { summary: timelineSummary }),
                }, segments.map(segment => h('span', {
                  key: `${segment.state}-${segment.from}`,
                  className: 'dppm-seg',
                  'data-state': segment.state,
                  style: { width: `${((segment.to - segment.from) / 1440) * 100}%` },
                }))),
                h('span', {
                  className: 'dppm-marker',
                  style: { left: markerLeft },
                  'aria-hidden': true,
                }),
              ),
              h('div', { className: 'dppm-axis', 'aria-hidden': true },
                ['00:00', '06:00', '12:00', '18:00', '24:00'].map(label => h('span', { key: label }, label)),
              ),
              h('div', { className: 'dppm-legend' },
                h('span', { className: 'dppm-legendItem' },
                  h(Dot, { className: 'dppm-legendDot', state: 'peak' }),
                  t('timeline.legend.peak'),
                ),
                h('span', { className: 'dppm-legendItem' },
                  h(Dot, { className: 'dppm-legendDot', state: 'normal' }),
                  t('timeline.legend.normal'),
                ),
              ),
              h('p', { className: 'dppm-caption' }, timelineSummary),
            ),
        h('div', { className: 'dppm-section' },
          h('div', { className: 'dppm-sectionHead' }, t('usage.title')),
          ...usageBody,
          h('p', { className: 'dppm-caption dppm-session' }, sessionLine),
          h('p', { className: 'dppm-caption dppm-hint' }, t('usage.settlementHint')),
        ),
        calendarLoading
          ? null
          : h('div', { className: 'dppm-section' },
              h('div', { className: 'dppm-sectionHead' }, t('pricing.title')),
              !periodKnown
                ? h('p', { className: 'dppm-caption' }, t('pricing.periodUnconfirmed'))
                : modelId === null
                  ? h('p', { className: 'dppm-caption' }, t('pricing.modelUnknown'))
                  : currentPrice === null
                    ? h('p', { className: 'dppm-caption' }, t('pricing.modelUnlisted', { model: modelId }))
                    : h(React.Fragment, null,
                        h('p', { className: 'dppm-caption' }, t('pricing.meta', {
                          model: modelId,
                          period: t(classification.isPeak ? 'period.peak' : 'period.normal'),
                        })),
                        h('div', { className: 'dppm-priceGrid' }, priceCells),
                      ),
            ),
        h('div', { className: 'dppm-foot' },
          h('div', { className: 'dppm-calRow' },
            h('span', { className: 'dppm-caption dppm-calText' }, calendarLine),
            calendarLoading
              ? null
              : h('button', {
                  type: 'button',
                  className: 'dppm-refresh',
                  disabled: calendarState.refreshing,
                  onClick: refreshCalendar,
                }, calendarState.refreshing ? t('calendar.refreshing') : t('calendar.refresh')),
          ),
          h('details', { className: 'dppm-details' },
            h('summary', null, t('footer.summary')),
            h('p', null, t('footer.rule')),
            h('p', null, t('footer.updated', { date: PRICING_CHECKED })),
          ),
        ))
      }

      return h('span', {
        ref: rootRef,
        className: 'dppm-anchor',
        style: { anchorName },
        'data-deepseek-peak-meter': status,
      },
      h('button', {
        ref: triggerRef,
        type: 'button',
        className: 'dppm-pill',
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        'aria-controls': open ? panelId : undefined,
        'aria-label': ariaLabel,
        title: open ? undefined : `${ariaLabel} · ${t('pill.openHint')}`,
        onClick: () => { setOpen(value => !value) },
      },
      h(ClockGlyph, { className: 'dppm-icon', state: status }),
      h('span', { className: 'dppm-label' },
        h('span', { className: 'dppm-pillStatus', 'data-state': status }, pillStatus),
        statusUncertain
          ? h('span', {
              className: 'dppm-uncertainMark',
              title: t('pill.uncertainNote'),
              'aria-hidden': true,
            }, '?')
          : null,
        h(Separator),
        h('span', null, rateText),
        h(Separator),
        h('span', null, costText),
        pillCountdown ? h(React.Fragment, null, h(Separator), h('span', null, pillCountdown)) : null,
      )),
      open ? createPortal(renderPanel(), document.body) : null)
    }

    // ---------- Styles ----------

    const CSS = `
.dppm-anchor {
  display: inline-flex;
  min-width: 0;
  max-width: 100%;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
}
.dppm-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  box-sizing: border-box;
  max-width: 100%;
  padding: 1px 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-variant-numeric: tabular-nums;
  line-height: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.dppm-pill[aria-expanded="true"] {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}
@media (hover: hover) {
  .dppm-pill:hover {
    background: var(--dsw-alias-bg-layer-2);
    color: var(--dsw-alias-label-primary);
  }
}
.dppm-pill:focus-visible,
.dppm-iconButton:focus-visible,
.dppm-refresh:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dppm-icon {
  display: block;
  width: 14px;
  height: 14px;
  flex: none;
}
.dppm-icon[data-state="normal"],
.dppm-dot[data-state="normal"] {
  color: var(--dsw-alias-state-success-primary);
}
.dppm-icon[data-state="peak"],
.dppm-dot[data-state="peak"] {
  color: var(--dsw-alias-state-warn-primary);
}
.dppm-icon[data-state="loading"],
.dppm-dot[data-state="loading"] {
  color: var(--dsw-alias-label-secondary);
}
.dppm-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dppm-pillStatus[data-state="normal"] {
  color: var(--dsw-alias-state-success-primary);
}
.dppm-pillStatus[data-state="peak"] {
  color: var(--dsw-alias-state-warn-primary);
}
.dppm-sep {
  margin: 0 5px;
  color: var(--dsw-alias-border-l2);
}
.dppm-uncertainMark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex: none;
  border: 1px solid var(--dsw-alias-state-error-primary);
  border-radius: 50%;
  color: var(--dsw-alias-state-error-primary);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
}
.dppm-panel {
  position: fixed;
  z-index: 1100;
  box-sizing: border-box;
  width: min(420px, calc(100vw - 24px));
  min-width: min(300px, calc(100vw - 24px));
  max-width: min(440px, calc(100vw - 24px));
  margin: 0;
  padding: 16px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-overlay);
  box-shadow: var(--dsw-elevation-prominent);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  cursor: default;
  max-height: calc(100dvh - 12px - max(12px, var(--dsh-frame-overlay-top, 12px)));
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-color: var(--dsw-alias-border-l2) transparent;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: calc(anchor(top) + 8px);
  left: anchor(left);
  right: 12px;
  height: fit-content;
  min-height: 0;
  align-self: end;
  justify-self: start;
  position-area: none;
  position-try-fallbacks: --dppm-window, --dppm-opposite, --dppm-tall, --dppm-viewport;
}
.dppm-panel:focus {
  outline: none;
}
.dppm-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}
.dppm-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-weight: 600;
  line-height: 18px;
}
.dppm-titleText {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dppm-iconButton {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: none;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
@media (hover: hover) {
  .dppm-iconButton:hover {
    background: var(--dsw-alias-bg-layer-2);
    color: var(--dsw-alias-label-primary);
  }
}
.dppm-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.dppm-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 22px;
}
.dppm-state[data-state="normal"] {
  color: var(--dsw-alias-state-success-primary);
}
.dppm-state[data-state="peak"] {
  color: var(--dsw-alias-state-warn-primary);
}
.dppm-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: currentColor;
}
.dppm-clock {
  flex: none;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
  font-variant-numeric: tabular-nums;
}
.dppm-caption {
  margin: 4px 0 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 16px;
  overflow-wrap: anywhere;
}
.dppm-countdown {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 10px;
  padding: 7px 10px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
}
.dppm-countdown strong {
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dppm-section {
  margin-top: 14px;
}
.dppm-sectionHead {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dppm-timelineWrap {
  position: relative;
  padding: 3px 0;
}
.dppm-timelineBar {
  display: flex;
  height: 8px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-2);
}
.dppm-seg {
  display: block;
  height: 100%;
  flex: none;
}
.dppm-seg[data-state="normal"] {
  background: var(--dsw-alias-state-success-primary);
  opacity: 0.6;
}
.dppm-seg[data-state="peak"] {
  background: var(--dsw-alias-state-warn-primary);
  opacity: 0.9;
}
.dppm-marker {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  border-radius: 1px;
  background: var(--dsw-alias-label-primary);
  box-shadow: 0 0 0 1px var(--dsw-alias-bg-overlay);
  pointer-events: none;
}
.dppm-axis {
  display: flex;
  justify-content: space-between;
  margin-top: 3px;
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  line-height: 14px;
  font-variant-numeric: tabular-nums;
}
.dppm-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 5px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 16px;
}
.dppm-legendItem {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.dppm-legendDot {
  width: 6px;
  height: 6px;
}
.dppm-rateRow {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.dppm-rateMain {
  color: var(--dsw-alias-label-primary);
  font-size: 16px;
  font-weight: 600;
  line-height: 22px;
  font-variant-numeric: tabular-nums;
}
.dppm-rateCost {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dppm-avgRow {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-top: 6px;
}
.dppm-avgRow .dppm-caption {
  margin: 0;
}
.dppm-avgValue {
  color: var(--dsw-alias-label-primary);
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.dppm-spark {
  display: flex;
  align-items: flex-end;
  gap: 1px;
  height: 30px;
  margin-top: 6px;
  padding-bottom: 2px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dppm-sparkCol {
  display: flex;
  align-items: flex-end;
  flex: 1 1 0;
  min-width: 1px;
  height: 100%;
}
.dppm-sparkFill {
  display: block;
  width: 100%;
  border-radius: 1px 1px 0 0;
  background: var(--dsw-alias-brand-primary);
  opacity: 0.65;
}
.dppm-waiting {
  padding: 6px 0 2px;
}
.dppm-session {
  margin-top: 8px;
}
.dppm-hint {
  margin-top: 6px;
}
.dppm-priceGrid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin-top: 8px;
}
.dppm-priceCell {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  padding: 7px 9px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
}
.dppm-priceLabel {
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  line-height: 14px;
}
.dppm-priceValue {
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-weight: 600;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
}
.dppm-foot {
  margin-top: 14px;
  padding-top: 9px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dppm-warnings {
  margin-bottom: 6px;
}
.dppm-warningsTop {
  margin-top: 8px;
  margin-bottom: 0;
  padding: 7px 9px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
}
.dppm-warning {
  margin: 0 0 4px;
  color: var(--dsw-alias-state-error-primary);
  font-size: 11px;
  line-height: 16px;
  overflow-wrap: anywhere;
}
.dppm-warning:last-child {
  margin-bottom: 0;
}
.dppm-calRow {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.dppm-calText {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
}
.dppm-refresh {
  flex: none;
  padding: 1px 5px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-brand-primary);
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
}
@media (hover: hover) {
  .dppm-refresh:hover {
    background: var(--dsw-alias-bg-layer-2);
  }
}
.dppm-refresh:disabled {
  color: var(--dsw-alias-label-secondary);
  background: transparent;
  cursor: default;
}
.dppm-details {
  margin-top: 7px;
}
.dppm-details summary {
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
  user-select: none;
}
.dppm-details p {
  margin: 5px 0 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 16px;
}
@position-try --dppm-window {
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: calc(anchor(top) + 8px);
  left: 12px;
  right: 12px;
  margin: 0;
  align-self: safe end;
  justify-self: safe end;
}
@position-try --dppm-opposite {
  top: calc(anchor(bottom) + 8px);
  bottom: 12px;
  align-self: start;
}
@position-try --dppm-tall {
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: 12px;
  left: anchor(left);
  right: 12px;
  margin: 0;
  align-self: safe start;
  justify-self: start;
}
@position-try --dppm-viewport {
  position-area: none;
  inset: max(12px, var(--dsh-frame-overlay-top, 12px)) 12px 12px;
  margin: 0;
  align-self: safe start;
  justify-self: safe end;
}
`

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.deepseekPeakMeter = 'style'
        style.textContent = CSS
        document.head.appendChild(style)
        return () => { style.remove() }
      }, 'deepseek-peak-meter: styles')

      ctx.effect(
        () => ctx.locale.register(NS, { zh, en }),
        'deepseek-peak-meter: dictionaries',
      )

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'deepseek-peak-meter',
        order: 2,
        locale: NS,
      }, PeakMeter))
    }

    return {
      inject: ['slots', 'locale'],
      apply,
      __internal: {
        BEIJING_OFFSET_MS,
        MODEL_PRICES,
        ROUTE: CALENDAR_ROUTE,
        locales: { zh, en },
        beijingParts,
        beijingTime,
        weekdayOf,
        dateKeyAfter,
        normalizeCalendarPayload,
        classifyDateKey,
        classifyNow,
        nextTransition,
        rateSample,
        appendSample,
        averageSamples,
        modelKindOf,
        priceFor,
        costOfBuckets,
        formatTokenRate,
        formatTokenCount,
        formatCny,
        formatPrice,
        formatCountdown,
        totalTokens,
      },
    }
  },
})
