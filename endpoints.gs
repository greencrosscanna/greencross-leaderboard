// ============================================================
//  Green Cross — Data Endpoints  (endpoints.gs)
//  getDirector*, getStore*, getLeaderboard* functions that
//  assemble payloads for the browser.  Also: avatar config,
//  date-range helpers, and admin data actions.
// ============================================================

/**
 * Convert a period string to a UTC date range suitable for Dutchie API calls.
 * All calendar math is done in local (Portland) time, then converted to UTC.
 *
 * @param  {string} period  'today' | 'wtd' | 'mtd' | 'qtd' | 'ytd'
 * @param  {Object} [ptPinned]  a ptNow_() already taken by the caller. Pass it whenever the caller
 *   reads the clock more than once in a request: this function is normally called BEFORE a Dutchie
 *   fetch and the caller's other reads come after it, so leaving each read to find its own "now"
 *   lets a request straddle midnight and mix two days. See the note in getStoreToday.
 * @return {Object} { fromUTC, toUTC, fromLocal, toLocal, daysElapsed, totalDays, period }
 */
function getDateRange_(period, ptPinned) {
  const pt = ptPinned || ptNow_();
  const { year: y, month: m, day: d, dateStr: todayStr } = pt;

  // PT midnight today → UTC ms (DST-correct)
  const todayStartMs = ptDateToUtcMs_(todayStr);
  const todayEndMs   = todayStartMs + 24 * 60 * 60 * 1000 - 1;

  let fromMs, toMs;

  switch ((period || 'mtd').toLowerCase()) {
    case 'today':
      fromMs = todayStartMs;
      toMs   = todayEndMs;
      break;
    case 'wtd': {
      // Go back to Monday (PT)
      const daysToMon = pt.dow === 0 ? 6 : pt.dow - 1;
      fromMs = todayStartMs - daysToMon * 24 * 60 * 60 * 1000;
      toMs   = todayEndMs;
      break;
    }
    case 'qtd': {
      const qStartMonth = Math.floor(m / 3) * 3;
      const qStr = y + '-' + String(qStartMonth + 1).padStart(2, '0') + '-01';
      fromMs = ptDateToUtcMs_(qStr);
      toMs   = todayEndMs;
      break;
    }
    case 'ytd': {
      fromMs = ptDateToUtcMs_(y + '-01-01');
      toMs   = todayEndMs;
      break;
    }
    case 'pp': {
      // Bi-weekly pay period — anchor and offset via shared helper.
      const { ppStartMs, ppEndMs } = currentPPStart_();
      fromMs = ppStartMs;
      toMs   = ppEndMs;
      break;
    }
    case '30d': {
      fromMs = todayStartMs - 29 * 24 * 60 * 60 * 1000; // last 30 days incl. today
      toMs   = todayEndMs;
      break;
    }
    case 'mtd':
    default: {
      const mtdStr = y + '-' + String(m + 1).padStart(2, '0') + '-01';
      fromMs = ptDateToUtcMs_(mtdStr);
      toMs   = todayEndMs;
      break;
    }
  }

  // fromMs / toMs are already UTC ms — no further offset needed
  const fromUTC = new Date(fromMs);
  const toUTC   = new Date(toMs);

  function fmtDate(ms) {
    return Utilities.formatDate(new Date(ms), STORE_TZ, 'yyyy-MM-dd');
  }

  const DAY_MS      = 24 * 60 * 60 * 1000;
  const daysElapsed = Math.max(1, Math.round((todayStartMs - fromMs) / DAY_MS) + 1);
  // toMs is end-of-last-day, so (toMs - fromMs) already spans the whole range;
  // round() alone gives the inclusive day count (no +1, which would over-count).
  const totalDays   = Math.max(1, Math.round((toMs - fromMs) / DAY_MS));

  return {
    fromUTC:     fromUTC.toISOString(),
    toUTC:       toUTC.toISOString(),
    fromLocal:   fmtDate(fromMs),
    toLocal:     fmtDate(toMs),
    daysElapsed: daysElapsed,
    totalDays:   totalDays,
    period:      (period || 'mtd').toLowerCase(),
  };
}

/* ══ ONE definition of "the period before this one" ═══════════════════════════════════════════════
 *
 * THE RULE: a part period is only ever compared against the SAME PART of the period before it.
 * Three days into a pay period, "vs. prior period" means the first three days of the last one.
 *
 * This used to take the prior range as `fromMs - span`, where span was the CURRENT range's full
 * width — and for a pay period `getDateRange_('pp')` runs to ppEndMs, the end of the whole 14 days,
 * including the days that have not happened yet. So on day three the board compared three days of
 * sales against fourteen, and Transactions and Total Discounts read hugely negative every time a
 * period opened. Sky, 2026-09-16: "we are 3 days into the period, it should show if we're +/- to
 * the first 3 days of last period, not the whole period."
 *
 * Sales / Hour was wrong in the other direction and worse, because the error was arithmetic rather
 * than a choice: it divided fourteen days of prior sales by THREE days of open hours.
 *
 * ALIGNING ON ELAPSED DAYS ALSO ALIGNS THE WEEKDAYS, which is why it is the right comparison and
 * not merely a fairer one. A pay period is a whole number of weeks, so day N of this period is the
 * same weekday as day N of the last. Comparing the first three days to the first three days is
 * Mon-Tue-Wed against Mon-Tue-Wed; comparing against a whole period mixes in two weekends.
 *
 * RATES DO NOT USE THIS — they use getPriorFullRange_. An average order value or a discount rate is
 * not distorted by how long you measure it, and the full prior period is the steadier benchmark.
 * Sky's own read, same report: "AOV seems to make sense that it compares to the average AOV over
 * the last period, that sets the benchmark." Totals are the ones that need like-for-like.
 *
 * AND IT IS ALIGNED TO THE TIME OF DAY, NOT JUST THE DAY (Sky, 2026-09-17: "is that evaluating
 * compared to day 4 of last period, or day 4 at the same time last period?"). It was the former,
 * and that is a second structural bias on top of the one fixed the day before. Aligning on whole
 * days put day 1-4 COMPLETE up against day 1-3 complete plus however much of day 4 has happened —
 * so every total opened each morning deeply negative and climbed back through the day, which is
 * the clock, not the business. On day 4 at 11am roughly a fifth of the compared trade had not
 * happened yet, which is the order of the -29.2% he was looking at.
 *
 * So the aligned window ends at the same wall-clock instant on its last day. Note this makes
 * Sales / Hour fair for free: once both windows span the same elapsed time, they divide by the
 * same hours, and the divisor stops being a third place to get this wrong.
 */
function getPriorRange_(currentRange) {
  return priorWindow_(currentRange, currentRange.daysElapsed, true);
}

/** The WHOLE period before this one — the benchmark for rates (AOV, UPT, discount rate). */
function getPriorFullRange_(currentRange) {
  return priorWindow_(currentRange, null);
}

/* Shared by both. `wantDays` null means the whole prior period.
 *
 * Day boundaries come from PT calendar-date shifts, never from fixed-ms arithmetic: a period that
 * contains a DST change is a whole number of calendar days but not a whole number of 24-hour spans,
 * and ms arithmetic lands an hour off midnight and formats back to the wrong date. Same rule, and
 * the same reason, as ptDateShift_/ppShift_ in dutchie_proxy.gs. */
function priorWindow_(currentRange, wantDays, alignToClock) {
  const DAY_MS    = 24 * 60 * 60 * 1000;
  const startStr  = priorPeriodStartStr_(currentRange);
  const startMs   = ptDateToUtcMs_(startStr);
  const curFromMs = ptDateToUtcMs_(currentRange.fromLocal);
  // The prior period ends the day before this one starts, so its length falls out of the two
  // starts — no per-period length table to drift out of step with priorPeriodStartStr_.
  const periodDays = Math.max(1, Math.round((curFromMs - startMs) / DAY_MS));
  // Clamped: a 31-day month-to-date has no 31st day to compare against in February.
  const days = wantDays == null
    ? periodDays
    : Math.max(1, Math.min(Math.round(wantDays), periodDays));
  const endStr = ptDateShift_(startStr, days - 1);

  /* CUT THE LAST DAY AT THE SAME CLOCK TIME AS NOW, so a part-day is compared against the same
     part-day. `elapsedToday` is ms since PT midnight, taken from the formatted wall clock rather
     than ms arithmetic for the same reason the day shifts are: a DST day is not 24 hours.
     Only when the current window's last day is TODAY and today is still running — a closed period
     asked for historically has nothing partial about it and keeps whole days. */
  const nowPt   = ptNow_();
  const isLive  = ptDateShift_(currentRange.fromLocal, days - 1) === nowPt.dateStr;
  const clock   = ptHourNow_();
  const elapsedToday = (clock.hour * 60 + clock.minute) * 60000;
  const cutToClock   = !!alignToClock && isLive && elapsedToday > 0;
  /* The same WALL CLOCK time on the aligned day, via ptDateTimeToUtcMs_ — never that day's midnight
     plus elapsed ms. The aligned day can be a 25-hour DST day while today is not, and the offset
     arithmetic lands an hour early on it. The existing DST guard in
     tests/kpi_comparison_window_test.js caught exactly that on the first attempt here. */
  const toMs = cutToClock
    ? ptDateTimeToUtcMs_(endStr, clock.hour, clock.minute) - 1
    : ptDateToUtcMs_(ptDateShift_(startStr, days)) - 1;

  return {
    fromUTC:    new Date(startMs).toISOString(),
    toUTC:      new Date(toMs).toISOString(),
    fromLocal:  startStr,
    toLocal:    endStr,
    days:       days,          // how many days this window actually covers
    periodDays: periodDays,    // how long the whole prior period is
    /* Whether the last day is a part-day, and how far into it. The card SAYS this (see
       renderKpiBlock) rather than leaving somebody to wonder why a total moved overnight, and
       getDirectorSummary divides Sales / Hour by it so the two sides use one number. */
    partialLastDay: cutToClock,
    elapsedMsToday: cutToClock ? elapsedToday : 0,
    period:     currentRange.period,
  };
}

/** PT date the period before `currentRange` started on. */
function priorPeriodStartStr_(currentRange) {
  const from = currentRange.fromLocal;
  switch ((currentRange.period || 'mtd').toLowerCase()) {
    case 'today': return ptDateShift_(from, -1);
    case 'wtd':   return ptDateShift_(from, -7);
    case '30d':   return ptDateShift_(from, -30);
    case 'pp':    return ptDateShift_(from, -payPeriodCfg_().days);
    case 'qtd':   return ptMonthStartBack_(from, 3);
    case 'ytd':   return ptMonthStartBack_(from, 12);
    case 'mtd':
    default:      return ptMonthStartBack_(from, 1);
  }
}

/** First of the month `monthsBack` before the one `dateStr` falls in. Calendar math, not ms. */
function ptMonthStartBack_(dateStr, monthsBack) {
  const y = Number(String(dateStr).slice(0, 4));
  const m = Number(String(dateStr).slice(5, 7));
  const t = y * 12 + (m - 1) - monthsBack;
  return Math.floor(t / 12) + '-' + String((t % 12) + 1).padStart(2, '0') + '-01';
}

/** Format a local-time date string "YYYY-MM-DD" from ms-since-epoch (UTC). */
function fmtDate_(ms) {
  const dt = new Date(ms);
  return dt.getUTCFullYear() + '-'
    + String(dt.getUTCMonth() + 1).padStart(2, '0') + '-'
    + String(dt.getUTCDate()).padStart(2, '0');
}

// ── Store trend cache (GAS CacheService, 4-hour TTL) ──────────
// Caches the per-store trend30d + trendPct objects so the expensive
// 30-day Dutchie transaction fetch can be skipped on cache hits.
const GC_STORE_TREND_CACHE_KEY = 'gc_store_trends_v1';

function getStoreTrendCache_() {
  try {
    var raw = CacheService.getScriptCache().get(GC_STORE_TREND_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch(e) { return null; }
}

function saveStoreTrendCache_(byStore30d) {
  try {
    var trends = Object.create(null);
    STORES.forEach(function(store) {
      trends[store.slug] = trendFromByDay_(aggregateByDay_(byStore30d[store.slug] || []));
    });
    // CacheService max TTL is 21600s (6h); use 4h so trends refresh mid-day
    CacheService.getScriptCache().put(GC_STORE_TREND_CACHE_KEY, JSON.stringify(trends), 14400);
    return trends;
  } catch(e) { return null; }
}

/**
 * Employee nameKeys to keep OFF the board — anyone Crew has marked retired/merged/deleted.
 *
 * The old hand-maintained GC_EXCLUDED_JSON list is no longer consulted. Sky confirmed it held only
 * retired people, which employment status now covers, and status keeps working for anyone Crew
 * retires in future without a soul touching Leaderboard.
 *
 * Five call sites in this file filter through here, which is why teaching this one function about
 * status retired staff from the kiosk, leaderboard, director view and standings all at once.
 */
function getExcluded_() {
  var out = new Set();
  try {
    // excludedKeys is built from EVERY GX Core row, so someone Crew retired is off the board on the
    // next roster read -- it no longer waits for this app's 30-day Dutchie roster to be re-synced,
    // which is what left ten retired people (Rebeka Perez among them) on the board. retiredKeys is
    // folded into it, so this is a superset of what this function used to return.
    var r = gxRoster_();
    Object.keys(r.excludedKeys || {}).forEach(function (k) { out.add(k); });
    (r.retiredKeys || []).forEach(function (k) { out.add(k); });
  }
  catch (e) { gxRosterWarn_(e); }
  return out;
}

/**
 * Job titles, keyed by nameKey. GX Core only; Crew is the only editor.
 * role_title is free text there, so it is normalized to the three values this app switches on.
 * Anything that does not map (Director, Intake Manager) is left out, and the caller defaults it.
 */
function getRoles_() {
  var out = Object.create(null);
  try {
    var recs = gxAllRecs_();
    Object.keys(recs).forEach(function (k) {
      var role = gxNormaliseRole_(recs[k].roleTitle);
      if (role) out[k] = role;
    });
  } catch (e) { gxRosterWarn_(e); }
  return out;
}

/** Crew writes human job titles ("Asst. Manager"); this app switches on slugs. */
function gxNormaliseRole_(title) {
  var t = String(title || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (!t) return '';
  if (t.indexOf('asst') === 0 || t.indexOf('assistant') === 0) return 'asst_manager';
  if (t.indexOf('store manager') === 0 || t === 'manager')      return 'store_manager';
  if (t.indexOf('budtender') === 0)                             return 'budtender';
  return '';   // intake manager, director, etc. — not a leaderboard rank, leave the local value
}

/**
 * Aggregate live-sales feed for the Sky wall — merges recent transactions
 * across all stores in ONE server-side fetch and caches it ~25 s, so every
 * viewer shares a single Dutchie hit instead of each client polling 6 stores.
 * @return {Object} { ok, sold, ticker:[{slug,who,qty,price,ts}], latestTs }
 */
function getAggTicker_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('gc_aggticker_v1');
  if (hit) { try { return JSON.parse(hit); } catch(e) {} }

  var range    = getDateRange_('today');
  var byStore  = fetchAllStoresTransactions_(range);
  var excluded = getExcluded_();
  var nicks    = getNicknames_();
  var sold = 0, items = [];

  STORES.forEach(function(store) {
    var txns = byStore[store.slug] || [];
    txns.forEach(function(tx) { sold += txNet_(tx); });
    // Newest ~12 sales per store for the feed (skip excluded employees).
    var recent = txns.filter(function(tx) {
      return !excluded.has(nameToKey_(txEmployee_(tx).name));
    }).slice(-12);
    recent.forEach(function(tx) {
      var emp = txEmployee_(tx);
      items.push({
        slug:  store.slug,
        who:   applyNickname_(emp.name, nicks),
        qty:   txItems_(tx),
        price: txTotal_(tx),
        ts:    tx.transactionDateLocalTime || tx.transactionDate || '',
      });
    });
  });

  items.sort(function(a, b) { return (a.ts < b.ts) ? 1 : (a.ts > b.ts) ? -1 : 0; }); // newest first
  items = items.slice(0, 40);

  var out = { ok: true, sold: r2_(sold), ticker: items, latestTs: items.length ? items[0].ts : '' };
  try { cache.put('gc_aggticker_v1', JSON.stringify(out), 25); } catch(e) {}
  return out;
}

/** Returns the current Employee of the Month record { employeeKey, since }, or null if unset. */
/**
 * Current Employee of the Month, as { employeeKey: <nameKey>, since }.
 *
 * Employee of the Month is an HR function and belongs to Crew. Crew writes it to the GX Core kv
 * registry as `cfg.eom` = {"employee_id":"…","since":"…"}, keyed on employee_id — NOT on a name.
 * That keying is the point: the local copy below is keyed on a nameKey derived from the person's
 * name, so a rename in Crew silently drops the star off the kiosk. Same flaw Crew already fixed for
 * avatar seeds by pinning them to employee_number.
 *
 * GX Core wins when it has a value; the local Script Property is the fallback so there is no window
 * where EoM cannot be set while Crew's picker is still being built. Once Crew ships, the local
 * branch and Leaderboard's own picker both go.
 */
function getEomCurrent_() {
  var central = gxEomFromCore_();
  // undefined = Crew has never written the key, so the old local value is still the best answer.
  // null = Crew HAS written it and the answer is "nobody" (cleared, or an id nobody here sold under).
  // Falling back in that second case would put a stale star back on the kiosk after somebody
  // deliberately cleared it, which is worse than showing none.
  if (central !== undefined) return central;
  try {
    var raw = getProps_().getProperty(GC_EOM_KEY);
    if (!raw) return null;
    var p = JSON.parse(raw);
    return (p && p.employeeKey) ? p : null;
  } catch(e) { return null; }
}

/** Read cfg.eom from GX Core and resolve its employee_id back to this app's nameKey. */
function gxEomFromCore_() {
  try {
    var raw = GXCore.getKv('cfg.eom');
    if (raw === null || raw === undefined) return undefined;   // never written
    if (String(raw).trim() === '') return null;                // written empty == deliberately nobody
    var v = (typeof raw === 'object') ? raw : JSON.parse(raw);
    var empId = String((v && v.employee_id) || '').trim();
    if (!empId) return null;
    var byKey = gxRoster_().byKey || {};
    var found = null;
    Object.keys(byKey).forEach(function (k) {
      if (!found && byKey[k].employeeId === empId) found = k;
    });
    // employee_id that is not in this store's roster (e.g. a transfer, or nobody sold in 30 days)
    // resolves to nothing rather than falling back — Crew said who it is, and it is not this person.
    return found ? { employeeKey: found, since: (v && v.since) || '', source: 'gxcore' } : null;
  } catch (e) { gxRosterWarn_(e); return undefined; }   // unreadable -> let the local value stand
}

/** Normalize a Dutchie name into a lookup key (lowercase, no periods/quotes, spaces→underscore). */
function nameToKey_(name) {
  return (name || '').toLowerCase().replace(/["'`]/g, '').replace(/\./g, '').replace(/\s+/g, '_').trim();
}

/**
 * Apply nickname to a raw Dutchie name.
 * - If a nickname is stored → return it exactly as typed (e.g. "Nate", "Zach B.")
 * - If no nickname stored   → return first name only, stripping the last initial
 *   (e.g. "Chris C." → "Chris"). Use Settings to disambiguate duplicates.
 *
 * Fallback: Dutchie sometimes returns only a first name ("Nathan") while the
 * roster (and saved key) has the full "Nathan W." — if the exact key misses,
 * we scan for any stored key whose first segment matches the single-word name.
 */
function applyNickname_(name, nicknames) {
  if (!name) return name;

  const key = nameToKey_(name);

  // 1. Exact key match → return stored nickname verbatim
  if (nicknames && nicknames[key]) return nicknames[key];

  // 2. First-name-only fallback for Dutchie name inconsistency
  const parts = name.trim().split(/\s+/);
  if (nicknames && parts.length === 1) {
    const firstKey = nameToKey_(parts[0]);
    const found = Object.keys(nicknames).find(function(k) {
      return k === firstKey || k.indexOf(firstKey + '_') === 0;
    });
    if (found) return nicknames[found];
  }

  // 3. No nickname — return first name only, stripping any embedded quotes
  return parts[0].replace(/["'`]/g, '');
}

/**
 * Aggregate today's performance across all stores for the director hero row.
 * Returns the same shape as getStoreToday() so the director can reuse gauge logic.
 *
 * @param {Object} byStoreToday  { storeSlug: [txn, ...] } — pre-fetched today txns
 */
function getDirectorToday(byStoreToday) {
  const { hour: nowHour, minute: nowMinute } = ptHourNow_();
  const elapsedHours = Math.max(0, Math.min(nowHour + nowMinute / 60 - STORE_OPEN_HOUR, STORE_HOURS));
  const dayFrac      = STORE_HOURS > 0 ? elapsedHours / STORE_HOURS : 0;

  const minutesLeft = STORE_CLOSE_HOUR * 60 - (nowHour * 60 + nowMinute);
  const storeClosed = minutesLeft <= 0;
  const _remH  = Math.floor(Math.max(0, minutesLeft) / 60);
  const _remM  = Math.max(0, minutesLeft) % 60;
  const timeRemainingLabel = storeClosed
    ? 'Closed'
    : _remH + ':' + String(_remM).padStart(2, '0');

  // Aggregate revenue + goals across all stores
  let totalRevenue  = 0;
  let totalGoal     = 0;
  let totalPaceGoal = 0;   // DOW-weighted expected-so-far, summed per store (NOT linear clock time)
  const combinedHourMap = Object.create(null);  // hour → { revenue, count }

  STORES.forEach(function(store) {
    const txns     = (byStoreToday || {})[store.slug] || [];
    const agg      = aggregateTransactions_(txns);
    const dailyGoal = getDailyGoal_(store.slug);

    totalRevenue  += agg.sales;
    totalGoal     += dailyGoal;
    totalPaceGoal += dailyGoal * expectedSalesFrac_(store, nowHour, nowMinute, dayFrac);

    // Merge hourly buckets
    const hm = aggregateByHour_(txns);
    Object.entries(hm).forEach(([h, v]) => {
      if (!combinedHourMap[h]) combinedHourMap[h] = { revenue: 0, count: 0 };
      combinedHourMap[h].revenue += v.revenue;
      combinedHourMap[h].count   += v.count;
    });
  });

  const pctToGoal  = totalGoal > 0 ? r3_(totalRevenue / totalGoal) : 0;
  // DOW-weighted chain pace (matches each store's hourly curve + Standings) — not linear clock time, so a
  // slow morning doesn't read as behind. Fraction of the day expected so far = totalPaceGoal / totalGoal.
  const paceGoal   = totalPaceGoal > 0 ? totalPaceGoal : totalGoal * dayFrac;
  const _expFrac   = totalGoal > 0 ? paceGoal / totalGoal : dayFrac;
  // Denominator floored at PACE_FLOOR_FRAC of the day (see pacedAgainstFloor_) so a near-zero
  // morning base can't turn one order into a headline. paceGap stays the TRUE dollar gap.
  const pace       = pacedAgainstFloor_(totalRevenue, paceGoal, totalGoal);
  const paceGap    = paceGoal > 0.5 ? r2_(totalRevenue - paceGoal) : 0;  // + ahead, − behind
  const toGo       = Math.max(0, totalGoal - totalRevenue);
  const MIN_PROJ_HOURS = 2;
  const projectedRevenue = storeClosed
    ? totalRevenue
    : (elapsedHours >= MIN_PROJ_HOURS)
      ? projectedEod_(totalRevenue, _expFrac, totalGoal)
      : 0;

  // Build hourly array (same shape as getStoreToday hourly)
  const maxRevenue = Math.max(1, ...Object.values(combinedHourMap).map(h => h.revenue));
  const hourly = [];
  for (let h = STORE_OPEN_HOUR; h < STORE_CLOSE_HOUR; h++) {
    const d   = combinedHourMap[h] || { revenue: 0, count: 0 };
    const lbl = h === 12 ? '12p' : h < 12 ? h + 'a' : (h - 12) + 'p';
    hourly.push({
      hour:      lbl,
      revenue:   Math.round(d.revenue),
      pct:       r1_((d.revenue / maxRevenue) * 100),
      current:   h === nowHour,
      projected: h > nowHour,
    });
  }

  // Prime all stores' hourly distributions in ONE parallel fetch (was: 6 sequential per-store
  // fetches = 60–90s cold). After this, getHourlyDist_ below is a cache hit for every store.
  try { primeHourlyDist_(STORES); } catch(e) {}

  // Sum per-store hourly targets (reads from cache — primed just above / by kiosk views)
  const hourlyTargetMap = Object.create(null);
  STORES.forEach(function(store) {
    const dailyGoal = getDailyGoal_(store.slug);
    if (dailyGoal <= 0) return;
    try {
      const dist = getHourlyDist_(store);
      if (!dist) return;
      for (let h = STORE_OPEN_HOUR; h < STORE_CLOSE_HOUR; h++) {
        hourlyTargetMap[h] = (hourlyTargetMap[h] || 0) + Math.round(dailyGoal * (dist[h] || 0));
      }
    } catch(e) {}
  });
  const hasTargets = Object.keys(hourlyTargetMap).length > 0;
  const hourlyTargets = hasTargets
    ? hourly.map(function(_, i) { return hourlyTargetMap[STORE_OPEN_HOUR + i] || 0; })
    : null;

  return {
    revenue:            r2_(totalRevenue),
    goal:               totalGoal,
    pctToGoal:          pctToGoal,
    pace:               pace,
    paceGap:            paceGap,
    toGo:               toGo,
    dayFrac:            r3_(dayFrac),
    // Chain-wide DOW-weighted position — see the note in getStoreToday. No single shape
    // here because this is six stores summed; the client uses the value and re-derives
    // its glide from the elapsed share of the day.
    expectedFrac:       r3_(_expFrac),
    projectedRevenue:   projectedRevenue,
    timeRemainingLabel: timeRemainingLabel,
    hourly:             hourly,
    hourlyTargets:      hourlyTargets,
  };
}

/**
 * The active crew, whether or not they have sold yet: everyone on a store's roster who belongs to that
 * store and is not excluded. ONE definition, read by both the Top Performers table (which lists them at
 * $0) and the Active Staff card (which counts them), so the two cannot disagree again.
 *
 * gxBelongsToStore_ is the gate because the roster is derived from 30 days of transactions: one covered
 * shift would otherwise leave someone on a store indefinitely, and put them under whichever store the
 * loop reached first. It never hides a seller -- sellers come from transactions, not from here.
 */
function activeCrewFill_() {
  const roster = getEmployeeRoster_();
  const out = [];
  STORES.forEach(function(store) {
    (roster[store.slug] || []).forEach(function(p) {
      if (gxIsExcluded_(p)) return;
      if (!gxBelongsToStore_(p, store)) return;
      out.push({ key: p.name.toLowerCase().replace(/\s+/g, '_'), person: p, store: store });
    });
  });
  return out;
}

function getDirectorSummary(params, pre) {
  pre = pre || {};
  const period = params.period || 'mtd';
  const range     = getDateRange_(period);
  const prior     = getPriorRange_(range);        // same elapsed days of the period before — TOTALS
  const priorFull = getPriorFullRange_(range);    // the whole period before — RATE benchmarks

  // Prefer the day-cached per-store aggregates (merge to a chain total); fall back
  // to a raw fetch + aggregate when called standalone (directorsummary action).
  const curr = pre.byStoreAgg
    ? mergeAggs_(Object.values(pre.byStoreAgg))
    : aggregateTransactions_(Object.values(pre.byStore || fetchAllStoresTransactions_(range)).flat());
  const prev = pre.prevByStoreAgg
    ? mergeAggs_(Object.values(pre.prevByStoreAgg))
    : aggregateTransactions_(Object.values(pre.prevByStore || fetchAllStoresTransactions_(prior)).flat());
  // The rate benchmark. Its days are a superset of `prior`'s and every one of them is settled, so
  // in a directorall build this is a second pass over the same day-cache, not a second fetch.
  //
  // WHEN IT IS NOT AVAILABLE THE CARD SAYS SO RATHER THAN PRETENDING. A caller that pre-fetched the
  // aligned window and not the full one gets the aligned window for the rates too — going and
  // fetching behind a caller that told us what it had is how a "pre-fetched" path grows a live
  // Dutchie call nobody costed. `rateDays` below reports which window was really used, and the
  // label on the card is drawn from that, so a narrower benchmark is visible instead of silent.
  let prevFull = prev, rateDays = prior.days;
  if (pre.prevFullByStoreAgg) {
    prevFull = mergeAggs_(Object.values(pre.prevFullByStoreAgg));
    rateDays = priorFull.days;
  } else if (prior.days === priorFull.days) {
    rateDays = priorFull.days;                     // whole period elapsed — same window, don't re-ask
  } else if (!pre.byStoreAgg && !pre.prevByStoreAgg) {
    prevFull = aggregateTransactions_(Object.values(
      pre.prevFullByStore || fetchAllStoresTransactions_(priorFull)).flat());
    rateDays = priorFull.days;
  }

  const allEmps       = Object.values(curr.byEmployee).filter(e => !gxIsExcluded_(e));
  // ACTIVE STAFF = everyone who sold this period PLUS the active crew who have not yet -- the same
  // people the Top Performers table lists. This card used to count sellers only, so two days into a
  // pay period it read 25 while the table directly below it listed 36 (Sky, 2026-09-15).
  const activeKeys    = Object.create(null);
  allEmps.forEach(function (e) { activeKeys[String(e.name || '').toLowerCase().replace(/\s+/g, '_')] = true; });
  activeCrewFill_().forEach(function (r) { activeKeys[r.key] = true; });
  const _discRed      = discountRedLineDec_();   // 2× the discount target
  const flaggedEmps   = allEmps.filter(e => e.discountRate > _discRed);

  /* SALES PER HOUR, over the OPEN HOURS THAT HAVE ACTUALLY HAPPENED.
   *
   * This has now been wrong twice in two days, in two different ways, and the second one is the
   * reason the divisor is computed once here and shared. It used to divide the prior window's
   * sales by `range.daysElapsed` — fourteen days of takings over three days of open hours. That
   * was fixed by giving each side its own day count. But BOTH sides then counted today as a whole
   * day of trading hours from the moment it began, so every morning the chain read hundreds of
   * dollars an hour light and climbed all day. At 11am on a 14-hour day only 3 of today's hours
   * have happened, so a whole-day divisor is off by a factor of four on that day.
   *
   * EACH SIDE STILL DIVIDES BY ITS OWN SPAN, and it is tempting to collapse them now that the
   * windows are clock-aligned — they are equal whenever the alignment holds. They are NOT equal
   * when the prior window is CLAMPED: thirty days into March compares against a 28-day February,
   * and one shared divisor then flatters whichever period is shorter. That clamp is the only case
   * where the two differ, which is exactly why it is the case that catches a wrong divisor.
   *
   * `elapsedHoursToday` clamps to [0, STORE_HOURS]: before opening it contributes nothing, after
   * close a full day, so an evening or historical read is whole days and unchanged. */
  const clockNow = ptHourNow_();
  const elapsedHoursToday = Math.max(0, Math.min(
    clockNow.hour + clockNow.minute / 60 - STORE_OPEN_HOUR, STORE_HOURS));
  const currHours = prior.partialLastDay
    ? Math.max(0, range.daysElapsed - 1) * STORE_HOURS + elapsedHoursToday
    : range.daysElapsed * STORE_HOURS;
  const prevHours = prior.partialLastDay
    ? Math.max(0, prior.days - 1) * STORE_HOURS + elapsedHoursToday
    : prior.days * STORE_HOURS;
  const salesPerHour  = currHours > 0 ? Math.round(curr.sales / currHours) : 0;
  const prevSPH       = prevHours > 0 ? Math.round(prev.sales / prevHours) : 0;

  return {
    period:    period,
    dateRange: { from: range.fromLocal, to: range.toLocal },
    totalSales:     curr.sales,
    transactions:   curr.transactions,
    avgOrderValue:  curr.avgOrderValue,
    avgUPT:         curr.avgUPT,
    totalDiscounts: curr.totalDiscounts,
    discountRate:   curr.discountRate,
    flaggedStaff:   flaggedEmps.length,
    flaggedStaffBreakdown: { repeat: flaggedEmps.length, new: 0 },
    activeStaff:    Object.keys(activeKeys).length,
    sellingStaff:   allEmps.length,   // of those, how many have rung a sale this period
    storeCount:     STORES.length,
    salesPerHour:   salesPerHour,
    // TOTALS are compared against the same elapsed slice of the period before (`prev`); RATES
    // against the whole period before (`prevFull`). See getPriorRange_ for why they differ.
    deltas: {
      totalSalesPct:   prev.sales       > 0 ? r3_((curr.sales - prev.sales) / prev.sales) : 0,
      transactions:    curr.transactions - prev.transactions,
      totalDiscounts:  r2_(curr.totalDiscounts - prev.totalDiscounts),
      salesPerHour:    salesPerHour - prevSPH,
      avgOrderValue:   r2_(curr.avgOrderValue  - prevFull.avgOrderValue),
      avgUPT:          r1_(curr.avgUPT         - prevFull.avgUPT),
      discountRatePts: r3_(curr.discountRate   - prevFull.discountRate),
    },
    // What each delta is measured against, so the card can SAY it. The report that prompted this
    // was titled "These KPI over/unders are confusing", and half of that was the arithmetic being
    // wrong — the other half was a card that never said what it was comparing you to.
    comparison: {
      currentDays: range.daysElapsed,   // how far into this period we are
      totalsDays:  prior.days,          // the window the totals are measured against
      rateDays:    rateDays,            // the window the rates are measured against
      periodDays:  prior.periodDays,    // how long the prior period was in full
      totalsFrom:  prior.fromLocal,
      totalsTo:    prior.toLocal,
      /* Whether the last compared day is cut at the current time of day. The card says "to this
         time" when it is, because otherwise a total that moves as the day goes on looks like a
         data fault rather than a comparison catching up. */
      totalsToTime: !!prior.partialLastDay,
    },
    lastUpdated: new Date().toISOString(),
  };
}

function getDirectorStores(params, pre) {
  pre = pre || {};
  const period   = params.period || 'mtd';
  const range    = getDateRange_(period);
  const todayR   = period === 'today' ? range : getDateRange_('today');
  const plans    = getStorePlans_();

  // Use pre-fetched data when called from directorall, otherwise fetch independently.
  // pre.byStoreAgg is the day-cached per-store aggregate (preferred); byStore raw is
  // only fetched when neither is supplied (standalone directorstores action).
  if (!pre.byStore && !pre.byStoreAgg) resetStoresUnavailable_();   // standalone: this call's failures only
  const byStore      = pre.byStore      || (pre.byStoreAgg ? {} : fetchAllStoresTransactions_(range));
  const byStoreToday = pre.byStoreToday || (period === 'today' ? byStore : fetchAllStoresTransactions_(todayR));
  const byStore30d   = pre.byStore30d   || null;  // 30-day window for trends (pre-fetched by directorall)
  const storeTrends  = pre.storeTrends  || null;  // pre-computed { slug: {trend30d,trendPct} } from cache

  // Look up the GX Core roster once for manager info
  const users = lbRosterList_();

  const storeSummaries = STORES.map(function(store) {
    const txnsToday = byStoreToday[store.slug] || [];
    const agg       = (pre.byStoreAgg && pre.byStoreAgg[store.slug]) || aggregateTransactions_(byStore[store.slug] || []);
    const aggToday  = aggregateTransactions_(txnsToday);

    const dailyGoal  = getDailyGoal_(store.slug);
    const periodGoal = getPeriodGoal_(store.slug, period, range);
    const vsplan     = periodGoal > 0 ? r3_((agg.sales - periodGoal) / periodGoal) : 0;

    // Pace for today: (revenue / goal) at DOW-weighted expected-so-far (matches the store's real
    // hourly curve, kiosk, and Standings — NOT linear clock time, so a slow morning doesn't read as
    // behind). Falls back to linear dayFrac if the hourly curve isn't warm yet.
    const { hour: nowLocalHour, minute: nowLocalMinute } = ptHourNow_();
    const elapsed      = Math.max(0, Math.min(nowLocalHour + nowLocalMinute / 60 - STORE_OPEN_HOUR, STORE_HOURS));
    const dayFrac      = elapsed / STORE_HOURS;
    const expectedFrac = expectedSalesFrac_(store, nowLocalHour, nowLocalMinute, dayFrac);
    const paceGoal     = dailyGoal * expectedFrac;
    const todayPace    = pacedAgainstFloor_(aggToday.sales, paceGoal, dailyGoal);

    // Projected EOD: extrapolate along the DOW-weighted curve; requires 2+ hours of data
    const MIN_PROJ_HOURS = 2;
    const projectedRevenue = (elapsed >= MIN_PROJ_HOURS)
      ? projectedEod_(aggToday.sales, expectedFrac, dailyGoal) : 0;
    const projectedPace    = (projectedRevenue > 0 && dailyGoal > 0)
      ? r3_((projectedRevenue - dailyGoal) / dailyGoal) : null;

    // Manager from user records
    const mgr = users.find(u => u.storeSlug === store.slug && u.role === 'store_manager') || {};

    // Flagged employees (over 2× the discount target)
    const flaggedEmps = Object.values(agg.byEmployee).filter(e => e.discountRate > discountRedLineDec_());

    // Tags: top / watch / flag (mutually exclusive, escalating severity)
    const tags = [];
    const tagTooltips = [];
    const vsplanPct = Math.abs(Math.round(vsplan * 100));
    if (vsplan >  0.05) { tags.push('top');  tagTooltips.push('+' + vsplanPct + '% over plan MTD'); }
    else if (vsplan < -0.08) { tags.push('flag');  tagTooltips.push(vsplanPct + '% behind plan MTD'); }
    else if (vsplan <  0)    { tags.push('watch'); tagTooltips.push(vsplanPct + '% behind plan MTD'); }

    return {
      slug:          store.slug,
      name:          store.name,
      staffCount:    Object.keys(agg.byEmployee).length,
      manager:       { name: mgr.displayName || '', initials: mgr.initials || '', role: 'store_manager' },
      rank:          0,  // assigned after sort
      sales:         agg.sales,
      goal:          periodGoal,
      vsplan:        vsplan,
      transactions:  agg.transactions,
      avgOrderValue: agg.avgOrderValue,
      avgUPT:        agg.avgUPT,
      discountRate:  agg.discountRate,
      ...(storeTrends && storeTrends[store.slug]
           ? storeTrends[store.slug]
           : trendFromByDay_(byStore30d ? aggregateByDay_(byStore30d[store.slug] || []) : {})),
      tags:          tags,
      tagTooltips:   tagTooltips,
      today:         { revenue: aggToday.sales, goal: dailyGoal, pace: todayPace, pctToGoal: dailyGoal > 0 ? r3_(aggToday.sales / dailyGoal) : 0, projected: projectedRevenue, projectedPace: projectedPace, dayFrac: r3_(dayFrac),
                       // Weighted pace position + the curve behind it, so the wall's hash marks
                       // land where the pace VALUE says they should (see getStoreToday).
                       expectedFrac: r3_(expectedFrac), hourShape: getHourlyDistCached_(store) || null,
                       transactions: aggToday.transactions, avgOrderValue: aggToday.avgOrderValue, avgUPT: aggToday.avgUPT, discountRate: aggToday.discountRate },
      flagCount:     flaggedEmps.length,
    };
  });

  // A store this build could not read has EMPTY numbers, not measured ones. Mark it so the screen
  // says "Unavailable" instead of $0, keep it out of the ranking (a $0 row would rank last and wear a
  // "behind plan" flag it did nothing to earn), and list it after the stores that were read.
  const unavailable = storesUnavailable_();
  storeSummaries.forEach(function (s) {
    s.unavailable = Object.prototype.hasOwnProperty.call(unavailable, s.slug) ? unavailable[s.slug] : null;
    if (s.unavailable) { s.tags = []; s.tagTooltips = []; s.flagCount = 0; }
  });

  // Sort by MTD % of plan descending (goal performance), assign ranks
  storeSummaries.sort((a, b) => ((a.unavailable ? 1 : 0) - (b.unavailable ? 1 : 0)) || ((b.vsplan || 0) - (a.vsplan || 0)));
  storeSummaries.forEach((s, i) => { s.rank = s.unavailable ? null : i + 1; });

  return {
    period:      period,
    dateRange:   { from: range.fromLocal, to: range.toLocal },
    stores:      storeSummaries,
    lastUpdated: new Date().toISOString(),
  };
}

function getDirectorStaff(params, pre) {
  pre = pre || {};
  const period    = params.period || 'mtd';
  const range     = getDateRange_(period);
  // Use pre-fetched data when called from directorall, otherwise fetch independently.
  const byStore   = pre.byStore   || (pre.byStoreAgg ? {} : fetchAllStoresTransactions_(range));
  const byStore30d = pre.byStore30d || null;

  // Build per-employee daily revenue buckets from the 30d window (for trend lines).
  const empDailyBuckets = Object.create(null); // { empKey: { 'YYYY-MM-DD': revenue } }
  if (byStore30d) {
    STORES.forEach(function(store) {
      (byStore30d[store.slug] || []).forEach(function(tx) {
        const emp = txEmployee_(tx);
        const key = emp.name.toLowerCase().replace(/\s+/g, '_');
        const ts  = tx.transactionDateLocalTime || tx.transactionDate || '';
        const day = ts.slice(0, 10);
        if (!day || day.length < 10) return;
        if (!empDailyBuckets[key]) empDailyBuckets[key] = {};
        empDailyBuckets[key][day] = (empDailyBuckets[key][day] || 0) + txTotal_(tx);
      });
    });
  }

  // Aggregate employees globally across all stores (skip excluded employees)
  const globalEmps = Object.create(null);

  STORES.forEach(function(store) {
    const agg = (pre.byStoreAgg && pre.byStoreAgg[store.slug]) || aggregateTransactions_(byStore[store.slug] || []);
    Object.values(agg.byEmployee).forEach(function(emp) {
      const key = emp.name.toLowerCase().replace(/\s+/g, '_');
      if (gxIsExcluded_(emp)) return;
      if (!globalEmps[key]) {
        globalEmps[key] = Object.assign({}, emp, {
          storeSlug: store.slug,
          storeName: store.name,
          tags: [],
        });
      } else {
        // Employee processed transactions at multiple stores (rare edge case)
        globalEmps[key].sales        += emp.sales;
        globalEmps[key].transactions += emp.transactions;
        globalEmps[key].items        += emp.items;
        globalEmps[key].discounts    += emp.discounts;
        globalEmps[key].discountsBdt += emp.discountsBdt;
        globalEmps[key].subtotal     += emp.subtotal;
      }
    });
  });

  // Include the FULL active roster — employees with no sales in the selected period appear with $0, so
  // Top Performers lists all active staff (not only those who rang a sale this period). Sellers keep
  // their real stats; roster-only names get zeroed metrics and their role from the settings roster.
  //
  // gxBelongsToStore_ gates this fill for the same reason it gates the kiosk's off-shift cards
  // (getStoreToday / getStoreLeaderboard): the roster is derived from 30 days of transactions, so one
  // covered shift leaves someone on a store's roster indefinitely. Here that had a SECOND symptom —
  // this loop assigns storeSlug from whichever store reaches the name first, so Drew Phillips
  // (home_store 'corporate') was listed at $0 under portland or river purely by iteration order.
  // Gating on crew membership fixes both: non-crew stop being filled in at all, and everyone who is
  // filled in lands under the one store they actually belong to, not the first one round the loop.
  //
  // This never hides a SELLER. Anyone with transactions is already in globalEmps from the loop above,
  // which this gate does not touch — so a corporate covering a shift still ranks with their real
  // numbers. The gate fails open on an unknown home_store, and in that case attribution stays
  // first-store-wins as before.
  activeCrewFill_().forEach(function(r) {
    const p = r.person, store = r.store;
    if (globalEmps[r.key]) return;   // already present from transactions — keep real stats
    globalEmps[r.key] = {
      initials:     p.initials,
      name:         p.name,
      role:         p.role || '',
      roleLabel:    p.roleLabel || '',
      storeSlug:    store.slug,
      storeName:    store.name,
      sales: 0, transactions: 0, items: 0, discounts: 0, discountsBdt: 0, subtotal: 0,
      tags: [],
    };
  });

  // Per-employee TODAY aggregation (for the Top Performers "Today" tab) — from byStoreToday,
  // keyed the same way as the period aggregation so it lines up per employee. Period-independent,
  // so it rides along in every directorall payload (MTD + PP) and the tab needs no extra fetch.
  const byStoreToday = pre.byStoreToday || {};
  const todayByEmp = Object.create(null);
  STORES.forEach(function(store) {
    const aggT = aggregateTransactions_(byStoreToday[store.slug] || []);
    Object.values(aggT.byEmployee).forEach(function(emp) {
      const key = emp.name.toLowerCase().replace(/\s+/g, '_');
      if (gxIsExcluded_(emp)) return;
      if (!todayByEmp[key]) todayByEmp[key] = { sales: 0, transactions: 0, items: 0, discountsBdt: 0, subtotal: 0 };
      todayByEmp[key].sales        += emp.sales;
      todayByEmp[key].transactions += emp.transactions;
      todayByEmp[key].items        += emp.items;
      todayByEmp[key].discountsBdt += emp.discountsBdt;
      todayByEmp[key].subtotal     += emp.subtotal;
    });
  });

  // Re-derive metrics and apply tags
  const _roles = getRoles_();
  const staffList = Object.values(globalEmps).map(function(emp) {
    const aov    = emp.transactions > 0 ? r2_(emp.sales / emp.transactions) : 0;
    const upt    = emp.transactions > 0 ? r1_(emp.items / emp.transactions)  : 0;
    const disc   = emp.subtotal     > 0 ? r3_(emp.discountsBdt / emp.subtotal) : 0;  // discretionary basis (excl. loyalty/promos)
    const empKey = emp.name.toLowerCase().replace(/\s+/g, '_');
    const trend  = trendFromByDay_(empDailyBuckets[empKey] || {}, { useAverage: true });
    const _t     = todayByEmp[empKey] || { sales: 0, transactions: 0, items: 0, discountsBdt: 0, subtotal: 0 };

    const tags = [];
    const staffTagTooltips = [];
    // Discount flag/watch tags retired — the discretionary-basis discount rate is
    // shown as a relative bar, and Veteran-discount outliers surface in the
    // dedicated Veteran Discount Watch (peer-relative). No stale flat-threshold tags.

    return {
      initials:      emp.initials,
      name:          emp.name,
      nameKey:       nameToKey_(emp.name),  // canonical key before nickname — matches settings page
      role:          emp.role || '',
      roleLabel:     own_(ROLE_LABELS, _roles[nameToKey_(emp.name)]) || emp.roleLabel || ROLE_LABELS.budtender,  // unassigned staff default to Budtender (matches Settings)
      storeSlug:     emp.storeSlug,
      storeName:     emp.storeName,
      hoursWorked:   0,   // Dutchie doesn't expose schedule hours; integrate separately
      sales:         emp.sales,
      transactions:  emp.transactions,
      avgOrderValue: aov,
      avgUPT:        upt,
      discountRate:  disc,
      trendPct:      trend.trendPct,
      trend30d:      trend.trend30d,
      tags:          tags,
      tagTooltips:   staffTagTooltips,
      today: {
        sales:         _t.sales,
        transactions:  _t.transactions,
        avgOrderValue: _t.transactions > 0 ? r2_(_t.sales / _t.transactions) : 0,
        avgUPT:        _t.transactions > 0 ? r1_(_t.items / _t.transactions)  : 0,
        discountRate:  _t.subtotal     > 0 ? r3_(_t.discountsBdt / _t.subtotal) : 0,
      },
    };
  });

  // Sort by sales, assign ranks, badge top performers
  staffList.sort((a, b) => b.sales - a.sales);
  const _nicknames = getNicknames_();
  staffList.forEach(function(s, i) {
    s.rank = i + 1;
    // fullName (management view): nickname REPLACES the first name but the Dutchie
    // last name is kept — e.g. "Sunshine Ward". No nickname → full Dutchie name.
    // s.name here is still the full Dutchie name ("First Last").
    var _nk = _nicknames[s.nameKey];
    if (_nk) {
      var _parts = s.name.trim().split(/\s+/);
      var _last  = _parts.length > 1 ? _parts[_parts.length - 1] : '';   // surname = last token
      s.fullName = gxWithSurname_(_nk, _last);                            // "Nickname Lastname"
    } else {
      s.fullName = s.name;   // full Dutchie name
    }
    s.name = applyNickname_(s.name, _nicknames);   // short display (first name / nickname) — kiosk + ticker
    // nameKey stays as the pre-nickname canonical key for avatar lookup
    if (i < 3 && !s.tags.includes('flag')) s.tags.push('top');
  });

  return {
    period:      period,
    dateRange:   { from: range.fromLocal, to: range.toLocal },
    totalActive: staffList.filter(s => s.transactions > 0).length,
    staff:       staffList,
    lastUpdated: new Date().toISOString(),
  };
}

/** Same as getDirectorStaff but shaped for the /leaderboard view. */
function getLeaderboardStaff(params, pre) {
  const data = getDirectorStaff(params, pre);
  return {
    period:        data.period,
    totalStaff:    data.totalActive,
    showing:       data.staff.length,
    avatarConfigs: getAvatarConfigs_(),
    staff:         data.staff.map(s => ({
      rank:          s.rank,
      initials:      s.initials,
      name:          s.name,
      role:          s.roleLabel || s.role || '',
      hours:         s.hoursWorked || 0,
      storeSlug:     s.storeSlug,
      storeName:     s.storeName,
      sales:         s.sales,
      transactions:  s.transactions,
      avgOrderValue: s.avgOrderValue,
      avgUPT:        s.avgUPT,
      discountRate:  s.discountRate,
      trendPct:      s.trendPct,
      trend30d:      s.trend30d,
      tags:          s.tags,
    })),
  };
}

function getDirectorAlerts(pre) {
  pre = pre || {};
  const range     = getDateRange_('mtd');
  // Use pre-fetched data when called from directorall, otherwise fetch independently.
  const byStore   = pre.byStore || (pre.byStoreAgg ? {} : fetchAllStoresTransactions_(range));
  const plans     = getStorePlans_();
  const alerts    = [];
  const discWatch = [];

  STORES.forEach(function(store) {
    const agg          = (pre.byStoreAgg && pre.byStoreAgg[store.slug]) || aggregateTransactions_(byStore[store.slug] || []);
    // DOW-weighted expected revenue for the completed days of the month. (The old
    // formula divided by days-elapsed instead of days-in-month, so every store was
    // always flagged ~−60-95% behind. This compares MTD sales against the realistic
    // to-date bar.)
    const proratedGoal = getProratedMonthGoalToDate_(store.slug);

    // Store behind plan?
    if (proratedGoal > 0) {
      const vsplan = (agg.sales - proratedGoal) / proratedGoal;
      if (vsplan < -0.05) {
        alerts.push({
          id:          'a-store-' + store.slug,
          severity:    vsplan < -0.10 ? 'hi' : 'mid',
          icon:        '📉',
          title:       store.name + ' is ' + Math.round(vsplan * 100) + '% vs. plan MTD',
          description: 'Avg ticket $' + agg.avgOrderValue + ' · Discount rate ' + Math.round(agg.discountRate * 100) + '%.',
          when:        'Updated just now',
          ctaLabel:    'Open store →',
          ctaTarget:   'store:' + store.slug,
        });
      }
    }

    // (Discount-watch alert retired — superseded by the Veteran Discount Watch,
    //  which is peer-relative on the discretionary basis.)
  });

  // Sort hi → mid → info
  const sevOrder = { hi: 0, mid: 1, info: 2 };
  alerts.sort((a, b) => (sevOrder[a.severity] || 2) - (sevOrder[b.severity] || 2));

  // Chain avg discount
  const allTxns  = Object.values(byStore).flat();
  const chainAgg = aggregateTransactions_(allTxns);

  return {
    alerts:               alerts,
    discountWatch:        discWatch,
    chainAvgDiscountRate: chainAgg.discountRate,
    lastUpdated:          new Date().toISOString(),
  };
}

// ============================================================
// EMPLOYEE STRETCH TARGETS
// ============================================================

/**
 * Returns a map of { nameKey: targetDollars } for every employee at a store.
 *
 * Algorithm:
 *   1. Fetch the last 28 days of transactions (excluding today).
 *   2. Group each transaction by employee × local-date to get daily sales.
 *   3. For each employee, average all days they actually worked (days with $0 are excluded —
 *      absent days shouldn't drag the target down).
 *   4. Multiply the average by 1.025 (+2.5 % stretch).
 *   5. Fall back to Math.round(dailyGoal / 4) for employees with no history.
 *
 * Results are cached in ScriptProperties keyed by store + date so the 28-day
 * fetch only runs ONCE per store per day, not on every 30-second poll.
 *
 * @param {string} storeSlug
 * @param {number} dailyGoal  Store-level daily goal (used for fallback)
 * @return {Object}  { nameKey: targetDollars, ... }
 */
/**
 * Drop cache entries older than `cutoff`, keeping today's and other stores'.
 *
 * The prune this replaces read the date with k.split(':')[1], but the key is
 * '<slug>:dow:<date>' -- index 1 is the literal string 'dow'. 'dow' < a yyyy-MM-dd
 * cutoff is always false, so nothing was ever deleted and the property grew without
 * bound toward the 9KB-per-value ScriptProperties limit, at which point setProperty
 * throws inside the leaderboard payload. Anchoring on the date at the END of the key
 * also means an entry in any other shape is unrecognized, and dropped rather than kept
 * forever -- which is what clears the entries left behind by the shared-key era.
 *
 * @param {Object} cache
 * @param {string} cutoff  yyyy-MM-dd; entries dated before this are removed
 * @return {Object} the same object, pruned in place
 */
function pruneEmpTargetCache_(cache, cutoff) {
  cache = cache || {};
  Object.keys(cache).forEach(function(k) {
    const m = /:(\d{4}-\d{2}-\d{2})$/.exec(k);
    if (!m || m[1] < cutoff) delete cache[k];
  });
  return cache;
}

/**
 * How busy `todayDow` is at this store relative to an average day, measured from the
 * SAME 28-day window the targets are built from — so it needs no goal state and no
 * second fetch, and it moves with the store instead of a hardcoded curve.
 *
 * Used only to aim an all-days average at a specific weekday. Returns 1 (no change)
 * whenever the evidence is too thin to trust: a weekday needs at least 2 dates of
 * store history, and the result is clamped to [0.5, 1.5] so one freak day — a holiday,
 * an outage, a soft open — cannot double or erase somebody's target.
 *
 * @param {Object} storeDays  { 'yyyy-MM-dd': storeSalesThatDay }
 * @param {number} todayDow   0=Sun … 6=Sat
 * @return {number} multiplier, 1 when indeterminate
 */
function storeDowFactor_(storeDays, todayDow) {
  const sums   = [0,0,0,0,0,0,0];
  const counts = [0,0,0,0,0,0,0];
  Object.keys(storeDays || {}).forEach(function(dateStr) {
    const v = storeDays[dateStr];
    if (!(v > 0)) return;
    const d = new Date(dateStr + 'T12:00:00').getDay();
    sums[d]   += v;
    counts[d] += 1;
  });

  if (counts[todayDow] < 2) return 1;

  const avgs = [];
  for (let d = 0; d <= 6; d++) if (counts[d] > 0) avgs.push(sums[d] / counts[d]);
  if (avgs.length < 2) return 1;

  const overall = avgs.reduce(function(a, b) { return a + b; }, 0) / avgs.length;
  if (!(overall > 0)) return 1;

  const factor = (sums[todayDow] / counts[todayDow]) / overall;
  if (!isFinite(factor) || factor <= 0) return 1;
  return Math.min(1.5, Math.max(0.5, factor));
}

/**
 * Pure per-employee target math, split out of computeEmpTargets_ so the kiosk, the
 * emptargetdiag route and tests/emp_targets_test.js all run THE SAME code. The
 * question this has to answer is "why is this person's target above that person's",
 * which the returned number alone cannot answer — so `detail` reports the basis each
 * target was computed on, not just the result.
 *
 * @param {Array}  txns      Transactions covering the 28-day window
 * @param {number} todayDow  0=Sun … 6=Sat
 * @param {number} fallback  Target for an employee with no usable history
 * @return {Object} { targets: {nameKey: dollars}, detail: {nameKey: {...}} }
 */
function empTargetsFromTxns_(txns, todayDow, fallback) {
  // Group: nameKey → { dateStr → dailySales }, and the store's own totals per
  // date (every ringing employee, so the weekday shape below is the store's).
  const empDays   = Object.create(null);
  const storeDays = Object.create(null);
  (txns || []).forEach(function(tx) {
    const ts  = tx.transactionDateLocalTime || tx.transactionDate || '';
    const day = ts.slice(0, 10);
    if (!day || day.length < 10) return;
    storeDays[day] = (storeDays[day] || 0) + txTotal_(tx);

    const emp = txEmployee_(tx);
    const key = emp.name.toLowerCase().replace(/\s+/g, '_');
    if (!key || key === 'unknown') return;
    if (!empDays[key]) empDays[key] = {};
    empDays[key][day] = (empDays[key][day] || 0) + txTotal_(tx);
  });

  const dowFactor = storeDowFactor_(storeDays, todayDow);

  // Average daily sales per employee — same day-of-week only, then +2.5 %.
  // Using the same DOW (e.g. only Sundays on a Sunday) means the target
  // reflects actual Sunday traffic, not a blend of busy Fridays and slow Tuesdays.
  // Fall back to all worked days if fewer than 2 same-DOW samples exist.
  const targets = {};
  const detail  = {};
  Object.entries(empDays).forEach(function([key, days]) {
    // Same-day-of-week entries
    const sameDowVals = Object.entries(days)
      .filter(([dateStr, v]) => v > 0 && new Date(dateStr + 'T12:00:00').getDay() === todayDow)
      .map(([, v]) => v);

    // Fall back to all worked days if we don't have at least 2 matching samples
    const usedSameDow = sameDowVals.length >= 2;
    const dayVals = usedSameDow
      ? sameDowVals
      : Object.values(days).filter(v => v > 0);

    const rawAvg = dayVals.length ? dayVals.reduce((s, v) => s + v, 0) / dayVals.length : 0;

    // A same-DOW average is already specific to today. An all-days average is NOT:
    // it blends every weekday this person worked, so used raw it hands a Sunday
    // filler the same number as a Saturday one. Scale it onto today's weekday using
    // the store's own shape from this same window. Only the fallback branch is
    // scaled — a target computed from real same-weekday history is left alone.
    const avg    = usedSameDow ? rawAvg : rawAvg * dowFactor;
    const target = dayVals.length === 0 ? fallback : Math.round(avg * 1.025);

    targets[key] = target;
    detail[key]  = {
      basis:        dayVals.length === 0 ? 'fallback'
                                         : (usedSameDow ? 'same-dow' : 'all-days-dow-scaled'),
      daysWorked:   Object.keys(days).length,
      sameDowCount: sameDowVals.length,
      sampleCount:  dayVals.length,
      avgDaily:     Math.round(avg),
      rawAvgDaily:  Math.round(rawAvg),
      dowFactor:    usedSameDow ? 1 : Math.round(dowFactor * 1000) / 1000,
      target:       target,
      days:         days,
    };
  });

  return { targets: targets, detail: detail };
}

function computeEmpTargets_(storeSlug, dailyGoal) {
  const props    = PropertiesService.getScriptProperties();
  const cacheRaw = props.getProperty(GC_EMP_TARGET_CACHE_KEY) || '{}';
  let   cache    = {};
  try { cache = JSON.parse(cacheRaw); } catch (e) { cache = {}; }

  const pt      = ptNow_();
  const today   = pt.dateStr;
  const cacheKey = storeSlug + ':dow:' + today;

  // Return cached result if it was computed today and has at least one entry
  if (cache[cacheKey] && typeof cache[cacheKey] === 'object'
      && Object.keys(cache[cacheKey]).length > 0) {
    return cache[cacheKey];
  }

  // Build a 28-day window ending yesterday (PT).
  // fetchStoreTransactions_ expects ISO 8601 strings, not raw ms.
  const todayStartMs  = ptDateToUtcMs_(today);
  const windowFromISO = new Date(todayStartMs - 28 * 24 * 60 * 60 * 1000).toISOString();
  const windowToISO   = new Date(todayStartMs - 1).toISOString();

  let txns = [];
  try {
    txns = fetchStoreTransactions_(storeSlug, windowFromISO, windowToISO);
  } catch (e) {
    // Fetch failed — return without caching so the next poll retries
    return {};
  }

  // Don't cache an empty result — let the next poll retry the fetch
  if (txns.length === 0) return {};

  const todayDow = pt.dow;   // 0=Sun … 6=Sat
  const fallback = dailyGoal > 0 ? Math.round(dailyGoal / 4) : 0;
  const targets  = empTargetsFromTxns_(txns, todayDow, fallback).targets;

  // Persist: keep entries for other stores/dates in the cache, add ours
  cache[cacheKey] = targets;
  props.setProperty(GC_EMP_TARGET_CACHE_KEY,
    JSON.stringify(pruneEmpTargetCache_(cache, fmtDate_(todayStartMs - 2 * 24 * 60 * 60 * 1000))));

  return targets;
}

/**
 * Read-only explanation of today's per-employee targets for one store. Answers
 * "how was this number set" with the inputs, not just the output — it reuses
 * empTargetsFromTxns_, so it can never drift from what the kiosk actually shows.
 *
 * Deliberately does NOT write the target cache: a diagnostic that mutates the
 * thing it measures is worse than none.
 *
 * @param {string} storeSlug
 * @return {Object}
 */
function diagEmpTargets_(storeSlug, dowOverride) {
  const pt           = ptNow_();
  const today        = pt.dateStr;
  const todayStartMs = ptDateToUtcMs_(today);
  const dailyGoal    = getDailyGoal_(storeSlug);
  const fallback     = dailyGoal > 0 ? Math.round(dailyGoal / 4) : 0;

  let txns = [];
  try {
    txns = fetchStoreTransactions_(
      storeSlug,
      new Date(todayStartMs - 28 * 24 * 60 * 60 * 1000).toISOString(),
      new Date(todayStartMs - 1).toISOString()
    );
  } catch (e) {
    return { ok: false, error: 'fetch failed: ' + e.message, store: storeSlug };
  }

  // dowOverride lets us ask "what would Tuesday's targets be" without waiting for
  // Tuesday — the same-DOW basis means every weekday produces a different table.
  const useDow = (dowOverride === 0 || dowOverride) ? Number(dowOverride) : pt.dow;
  const res  = empTargetsFromTxns_(txns, useDow, fallback);
  const rows = Object.keys(res.detail).map(function(k) {
    const d = res.detail[k];
    return {
      nameKey:      k,
      target:       d.target,
      basis:        d.basis,
      avgDaily:     d.avgDaily,
      daysWorked:   d.daysWorked,
      sameDowCount: d.sameDowCount,
      sampleCount:  d.sampleCount,
      rawAvgDaily:  d.rawAvgDaily,
      dowFactor:    d.dowFactor,
      days:         d.days,
    };
  }).sort(function(a, b) { return b.target - a.target; });

  return {
    ok:        true,
    store:     storeSlug,
    date:      today,
    dow:       useDow,
    dailyGoal: dailyGoal,
    fallback:  fallback,
    txnCount:  txns.length,
    employees: rows,
  };
}

// ============================================================
// STORE / KIOSK ENDPOINTS
// ============================================================

/**
 * How far the by-hour bars may sit ABOVE the live day total before the snapshot is judged stale.
 * This is a rounding allowance and nothing more: every hour is Math.round-ed on its own, so a full
 * open-to-close chart can drift up to ~$0.50 per hour away from the un-rounded day total. One dollar
 * per hour is that, doubled. Deliberately NOT a percentage — a percentage of a big day is a large
 * number of real dollars, and the whole point is that the chart may never out-claim the headline.
 */
function hourFreezeTolerance_(hours) { return Math.max(1, hours); }

/**
 * What each hour's bar shows, reconciling the frozen snapshot against the live fetch.
 *
 * Pure on purpose — no clock, no ScriptProperties, no Dutchie — so tests/hour_freeze_test.js can
 * drive the cases that only ever happen once a day on a live kiosk.
 *
 * TWO RULES, AND THEY PULL IN OPPOSITE DIRECTIONS.
 *
 * 1. NEVER FREEZE A ZERO. A failed Dutchie call is indistinguishable from a quiet hour downstream —
 *    fetchTxnPagesByKey_ returns [] on a non-200 or a parse error — so an outage made every completed
 *    hour read $0 and the freeze locked those zeros in for the rest of the day. That is the "hourly
 *    data is missing from when the app was down" bug: the sales were in Dutchie the whole time, but
 *    12p/1p/2p stayed empty on the kiosk long after it recovered. A zero is exactly the value
 *    freezing has no reason to protect — the freeze exists so a settled hour's bar can't drift, and
 *    $0 has nothing to drift from.
 *
 * 2. THE BARS MAY NEVER OUT-CLAIM THE DAY TOTAL. Every transaction lands in exactly one bucket, so
 *    the bars can only sum to LESS than the day (a sale outside store hours is charted nowhere) —
 *    never more. Sky, 2026-09-02: River read $266 sold while the 9a bar alone read $636.
 *
 *    The snapshot was written once, on the first read after the hour closed, and never revisited.
 *    Anything that removes money from a settled hour afterwards — a ticket voided out of the retail
 *    set, a return posted against the original sale — drops the day total and leaves the bar behind.
 *    Freezing was only ever meant to stop a bar WOBBLING; it was never meant to outrank the number
 *    printed six inches above it, and a kiosk the whole staff reads has to agree with itself.
 *
 *    So when the bars over-claim, the settled hours are re-snapshotted from live. Only DOWNWARD, and
 *    only from a non-zero live hour, which is rule 1 doing its job on the way back: a fetch that lost
 *    an hour reports $0 for it and is refused as evidence, exactly as it is when freezing.
 *
 * @param {Object} hourMap  live { hour: {revenue} } from aggregateByHour_
 * @param {Object} frozen   the stored snapshot ({} on the first read of the day)
 * @param {Object} o        { openHour, closeHour, nowHour, isPreOpen, dayTotal }
 * @return {{dispRev:Object, frozen:Object, dirty:boolean, healed:boolean}}
 */
function hourFreezeDisplay_(hourMap, frozen, o) {
  const openHour  = o.openHour, closeHour = o.closeHour;
  const nowHour   = o.nowHour,  isPreOpen = !!o.isPreOpen;
  const dayTotal  = Number(o.dayTotal) || 0;

  // Copy, dropping anything non-positive: a stored 0 means "not frozen yet" (rule 1), and keeping it
  // as a key would make `f[h] > 0` and the heal below disagree about what is snapshotted.
  const f = {};
  Object.keys(frozen || {}).forEach(function (k) {
    const n = Number(frozen[k]);
    if (n > 0) f[k] = n;
  });

  const settled = function (h) { return !isPreOpen && h < nowHour; };

  let dirty = false, healed = false;

  /* A SNAPSHOT THAT KNOWS THE FUTURE IS NOT THIS DAY'S. Only a COMPLETED hour is ever written, so an
     entry for an hour that has not finished yet cannot have come from today. It came from a request
     that straddled midnight: started at 23:59:5x, read hour 23, fetched that day, then finished after
     midnight and stamped the whole finished day with tomorrow's date. That is the write that put all
     fourteen hours of Sep 1 — 9a at $636 — into River's Sep 2 snapshot.
     getStoreToday now pins one clock read per request, which stops it happening again. This is the
     second lock, and the one that cleans up a day already poisoned: discard the WHOLE snapshot, not
     just the impossible hours, because one bad write produced all of them. */
  let fromAnotherDay = false;
  Object.keys(f).forEach(function (k) { if (!settled(Number(k))) fromAnotherDay = true; });
  if (fromAnotherDay) {
    Object.keys(f).forEach(function (k) { delete f[k]; });
    dirty = true;
  }

  const live = {}, disp = {};
  for (let h = openHour; h < closeHour; h++) {
    live[h] = Math.round(((hourMap && hourMap[h]) || { revenue: 0 }).revenue || 0);
    if (settled(h)) {                          // completed hour → serve/lock the frozen value
      if (!(f[h] > 0) && live[h] > 0) { f[h] = live[h]; dirty = true; }
      disp[h] = f[h] > 0 ? f[h] : live[h];
    } else {
      disp[h] = live[h];                       // current/future/pre-open → live
    }
  }

  let shown = 0;
  for (let h = openHour; h < closeHour; h++) shown += disp[h];

  if (!isPreOpen && shown - dayTotal > hourFreezeTolerance_(closeHour - openHour)) {
    for (let h = openHour; h < closeHour; h++) {
      if (!settled(h)) continue;
      if (!(live[h] > 0)) continue;            // rule 1, in reverse: a zero is not evidence
      if (live[h] >= disp[h]) continue;        // heals DOWN only
      f[h] = live[h]; disp[h] = live[h];
      dirty = true; healed = true;
    }
  }

  return { dispRev: disp, frozen: f, dirty: dirty, healed: healed };
}

function getStoreToday(store, params) {
  // Cache full responses for 55 seconds (skip when sinceTs polling — those need live data)
  const isSincePoll = params && params.sinceTs;
  if (!isSincePoll) {
    const scriptCache = CacheService.getScriptCache();
    const cacheKey    = 'storeToday:' + store.slug;
    const hit         = scriptCache.get(cacheKey);
    if (hit) {
      try { return JSON.parse(hit); } catch(e) {}
    }
  }

  /* ONE CLOCK READ, PINNED FOR THE WHOLE REQUEST — and this is not tidiness.
   *
   * This function used to read the clock four separate times: the hour here, the date for the
   * "today" fetch range, the day-of-week for the goal, and the date in the by-hour freeze key
   * further down. A Dutchie fetch sits between the first and the last, so those reads are SECONDS
   * apart, and one night a second they straddle midnight.
   *
   * A request that starts at 23:59:5x reads hour 23 and fetches YESTERDAY's full day — correctly,
   * that is still yesterday — then finishes after midnight and stamps the result with TOMORROW's
   * date. Every hour 8..21 is "completed" against hour 23, so the whole of yesterday gets frozen
   * into today's by-hour snapshot, and the kiosk opens showing a finished day it never had. That is
   * what Sky saw on 2026-09-02: River read $266 sold while the 9a bar read $636, and the snapshot
   * held all fourteen hours of Sep 1 under the Sep 2 key. The kiosk polls every 30-60s, so it walks
   * into that window most nights.
   *
   * Whatever instant this request belongs to, it belongs to ONE of them. */
  const _pt       = ptNow_();
  const nowHour   = _pt.hour;
  const nowMinute = _pt.minute;

  // Pre-open: before 8 am show previous day's final stats so openers can
  // see what the closing shift accomplished without fetching empty today data.
  const isPreOpen = nowHour < STORE_OPEN_HOUR;

  const todayR = getDateRange_('today', _pt);

  // Yesterday's UTC window (DST-correct)
  const todayStartMs = ptDateToUtcMs_(_pt.dateStr);
  const ydayMs       = todayStartMs - 24 * 60 * 60 * 1000;
  const ydayRange    = {
    fromUTC: new Date(ydayMs).toISOString(),
    toUTC:   new Date(todayStartMs - 1).toISOString(),
  };

  const fetchRange = isPreOpen ? ydayRange : todayR;
  const txns   = fetchStoreTransactions_(store.slug, fetchRange.fromUTC, fetchRange.toUTC);
  const agg    = aggregateTransactions_(txns);
  const hourMap = aggregateByHour_(txns);

  // The ticker shows the SAME name as the staff card, with no second opinion.
  //
  // It used to keep its own disambiguator: count first names across THIS STORE's roster and, on a
  // clash, rebuild the name as "Zach R." Once the card's name is derived suite-wide, that second
  // opinion can only disagree with the first, and it did so two ways. It appended a period the card
  // does not have, so one person read "Zach R" on their card and "Zach R." in the ticker. And with
  // no clash at this store it returned parts[0] — TRUNCATING a name that already carried an initial,
  // so Nate S covering a shift where the other Nate does not work had a card saying "Nate S" and a
  // ticker saying "Nate".
  //
  // getNicknames_ already answers the question, and answers it better: it compares against the live
  // roster suite-wide rather than against whoever happens to sell at one store.
  const _tickerNicks = getNicknames_(store);

  // Goal: use yesterday's DOW when pre-open so % reflects how yesterday did
  // vs yesterday's target. Pre-open DOW: (today.dow + 6) % 7 (e.g. Mon→Sun).
  const todayDow    = _pt.dow;
  const yesterdayDow = (todayDow + 6) % 7;
  const dailyGoal = isPreOpen
    ? getDailyGoalForDow_(store.slug, yesterdayDow)
    : getDailyGoal_(store.slug);

  // Pace & projection — DOW-WEIGHTED so a slow morning doesn't read as "behind." Expected-so-far follows
  // the store's historical hourly sales curve (same shape as the by-hour target notches + Standings pace),
  // NOT linear clock time. Mornings are slow and afternoons busy, so linear time over-expects early and
  // makes a team feel grossly behind when they're actually on track — which demotivates. Falls back to
  // linear time if the hourly curve isn't warm yet.
  const elapsedHours = Math.max(0, Math.min(nowHour + nowMinute / 60 - STORE_OPEN_HOUR, STORE_HOURS));
  const dayFrac      = STORE_HOURS > 0 ? elapsedHours / STORE_HOURS : 0;
  const expectedFrac = isPreOpen ? dayFrac : expectedSalesFrac_(store, nowHour, nowMinute, dayFrac);
  const paceGoal     = dailyGoal * expectedFrac;
  // Pre-open: pace = how far above/below yesterday's goal the final result was
  const pace = isPreOpen
    ? (dailyGoal > 0 ? r3_((agg.sales - dailyGoal) / dailyGoal) : 0)
    : pacedAgainstFloor_(agg.sales, paceGoal, dailyGoal);
  const pctToGoal = dailyGoal > 0 ? r3_(agg.sales / dailyGoal) : 0;

  // Time remaining label
  const minutesLeft = STORE_CLOSE_HOUR * 60 - (nowHour * 60 + nowMinute);
  const storeClosed = !isPreOpen && minutesLeft <= 0;
  const _remH   = Math.floor(Math.max(0, minutesLeft) / 60);
  const _remM   = Math.max(0, minutesLeft) % 60;
  const _remFmt = _remH + ':' + String(_remM).padStart(2, '0');
  const timeRemainingLabel = isPreOpen  ? 'Pre-open'
    : storeClosed                       ? 'Closed'
    : _remFmt;

  // Project EOD revenue on the DOW-weighted curve (sales ÷ expected-fraction-by-now) so a slow morning
  // projects to the real finish, not a linear under-shoot that makes the goal look out of reach.
  // projectedEod_ owns the small-denominator guard AND shrinks toward the goal while the day is young —
  // the ≥2h gate alone still left the 10am number missing the finish by 23 points of goal. See the
  // fitted constant and its data in dutchie_fetch.gs.
  const MIN_PROJ_HOURS = 2;
  const projectedRevenue = (isPreOpen || storeClosed)
    ? agg.sales
    : (elapsedHours >= MIN_PROJ_HOURS)
      ? projectedEod_(agg.sales, expectedFrac, dailyGoal)
      : 0;

  // Hourly bar chart. FREEZE completed hours so a past hour's bar never changes after it ends
  // (bug: "today by hour totals changing after the period passed" — re-aggregating live let late-settling
  // txns / in-place return adjustments shift a finished hour). The first pull after an hour completes
  // snapshots it; later pulls read the snapshot. Only the CURRENT hour stays live; the daily total
  // (agg.sales) still nets returns. Snapshot is per-store-per-day; yesterday's key is pruned on write.
  const _today    = _pt.dateStr;
  const _freezeK  = 'GC_HOURFREEZE_' + store.slug + '_' + _today;
  const _props    = getProps_();
  let _frozen = Object.create(null);
  try { _frozen = JSON.parse(_props.getProperty(_freezeK) || '{}'); } catch (e) {}
  let _freezeDirty = false;

  // Both freeze rules — never snapshot a zero, and never let the bars out-claim the day total —
  // live in hourFreezeDisplay_ above, where they are pure and under test.
  const _hf = hourFreezeDisplay_(hourMap, _frozen, {
    openHour:  STORE_OPEN_HOUR,
    closeHour: STORE_CLOSE_HOUR,
    nowHour:   nowHour,
    isPreOpen: isPreOpen,
    dayTotal:  agg.sales,
  });
  const dispRev = _hf.dispRev;
  _frozen      = _hf.frozen;
  _freezeDirty = _hf.dirty;
  if (_hf.healed) {
    Logger.log('[hourfreeze] ' + store.slug + ' ' + _today + ': bars out-claimed the day total — '
      + 'settled hours re-snapshotted from live (day $' + agg.sales + ')');
  }
  if (_freezeDirty) {
    try {
      _props.setProperty(_freezeK, JSON.stringify(_frozen));
      const _y = Utilities.formatDate(new Date(ptDateToUtcMs_(_today) - 12 * 3600000), STORE_TZ, 'yyyy-MM-dd');
      _props.deleteProperty('GC_HOURFREEZE_' + store.slug + '_' + _y);   // prune prior day
    } catch (e) {}
  }

  // When pre-open, all bars are "final" (no current/projected)
  const maxRevenue = Math.max(1, ...Object.keys(dispRev).map(h => dispRev[h]));
  const hourly = [];
  for (let h = STORE_OPEN_HOUR; h < STORE_CLOSE_HOUR; h++) {
    const lbl = h === 12 ? '12p' : h < 12 ? h + 'a' : (h - 12) + 'p';
    hourly.push({
      hour:      lbl,
      revenue:   dispRev[h] || 0,
      pct:       r1_(((dispRev[h] || 0) / maxRevenue) * 100),
      current:   !isPreOpen && h === nowHour,
      projected: !isPreOpen && h > nowHour,
    });
  }

  // Per-hour targets: scale daily goal by the same-DOW historical shape. Cache-ONLY read so the kiosk
  // NEVER pays the cold multi-fetch (that was the 60s+ load) — the warmer primes the shape going into the
  // day. If the shape isn't warm yet (e.g. right after a deploy), fall back to FLAT targets so the line is
  // never missing and the load stays instant; it fills in with the real curve on the next warm.
  let hourlyTargets = null;
  try {
    const dist = getHourlyDistCached_(store);
    const _nH  = STORE_CLOSE_HOUR - STORE_OPEN_HOUR;
    hourlyTargets = [];
    for (let h = STORE_OPEN_HOUR; h < STORE_CLOSE_HOUR; h++) {
      hourlyTargets.push(dist ? Math.round(dailyGoal * (dist[h] || 0)) : Math.round(dailyGoal / _nH));
    }
  } catch(e) {
    Logger.log('hourlyTargets error: ' + e);
  }

  // Build shift strip: active employees (have transactions today) + known
  // roster employees who haven't transacted yet (shown as off-shift).
  const _shiftNicks = getNicknames_(store);
  const activeEmps = Object.values(agg.byEmployee)
    .filter(emp => !gxIsExcluded_(emp))
    .sort((a, b) => b.sales - a.sales)
    .map(emp => ({
      initials:     emp.initials,
      name:         applyNickname_(emp.name, _shiftNicks),  // apply nickname for consistent display
      nameKey:      nameToKey_(emp.name),  // pre-nickname canonical key — frontend uses this for initials + avatar lookup
      status:       'on',
      sales:        emp.sales,
      transactions: emp.transactions || 0,  // stored in EOD snapshot → historical view shows per-employee txns
      note:         null,
    }));

  const activeIds = new Set(
    Object.values(agg.byEmployee).map(e => String(e.id)).filter(Boolean)
  );
  const activeNames = new Set(
    Object.values(agg.byEmployee).map(e => e.name.toLowerCase())
  );

  // Pull in roster employees not yet seen today (apply nicknames so display is consistent).
  //
  // gxBelongsToStore_ gates this list, and ONLY this list. The roster is derived from 30 days of
  // transactions, so anyone who covered a single shift here lingers as an "off shift" ghost card
  // every day after — Drew Phillips (home_store 'corporate') sat on both Portland and River that
  // way. Someone who is not this store's crew is only on this board when they are actually
  // transacting, and a transactor is in activeEmps above, which this gate never touches.
  // The gate fails open when home_store is unknown, so nobody vanishes on a cold lookup.
  const rosterEmps = (getEmployeeRoster_()[store.slug] || [])
    .filter(e => !activeIds.has(String(e.id)) && !activeNames.has(e.name.toLowerCase()) && !gxIsExcluded_(e)
                 && gxBelongsToStore_(e, store))
    .map(e => ({
      initials:     e.initials,
      name:         applyNickname_(e.name, _shiftNicks),
      nameKey:      nameToKey_(e.name),  // pre-nickname canonical key
      status:       'off',
      sales:        0,
      transactions: 0,
      note:         null,
    }));

  const onShift = activeEmps.concat(rosterEmps);

  // Helper: build a ticker item from a transaction
  function makeTicker_(tx) {
    const emp = txEmployee_(tx);
    const displayName = applyNickname_(emp.name, _tickerNicks);
    return {
      who:    displayName,
      // Stable key so the kiosk can tie a sale to that person's card without name guessing
      whoKey: nameToKey_(emp.name),
      qty:    txItems_(tx),   // distinct SKUs — see txItems_ for cannabis UPT rationale
      price:  txTotal_(tx),
      ts:     tx.transactionDateLocalTime || tx.transactionDate || '',
    };
  }

  // What counts as a "big" sale. Rides in from the client (GC.THRESHOLDS.bigTransactionMin) so there
  // is one source for it; the default only matters to a caller that doesn't send one. Declared up here
  // because BOTH big-sale surfaces below read it — the standing trophy and the 15-minute window list.
  const bigMin = Number(params && params.bigMin) > 0 ? Number(params.bigMin) : 100;

  // Biggest single transaction of the day. The kiosk shows this as a standing "Biggest Sale"
  // trophy, so it has to be the real day's best — the 10-item ticker seed can't tell you that,
  // and a kiosk restarted at 5pm would otherwise crown an afternoon sale.
  //
  // It also has to CLEAR THE BAR. This used to be an unconditional max, so on a slow morning the
  // trophy crowned whatever the day's largest ticket happened to be — a $68 sale wearing "BIGGEST
  // SALE" reads as a joke on the kiosk and devalues the trophy on the day it IS earned. Same floor
  // as the banner/flame treatment (bigMin, the client's GC.THRESHOLDS.bigTransactionMin), so all
  // three big-sale surfaces agree on what counts as big. Below the floor there is simply no trophy.
  function topSaleToday_() {
    let best = null;
    for (let i = 0; i < txns.length; i++) {
      const tx = txns[i];
      if (gxIsExcluded_(txEmployee_(tx))) continue;
      if (txTotal_(tx) < bigMin) continue;
      if (!best || txTotal_(tx) > best.price) best = makeTicker_(tx);
    }
    return best;
  }
  const topSale = isPreOpen ? null : topSaleToday_();

  // Big sales still inside the kiosk's reward window. The kiosk paints its big-sale treatment
  // from the SALE'S timestamp rather than from when the event happened to arrive, so a reload —
  // or a slideshow rotation coming back around — restores the banner and the seller's flame with
  // the right time left on them. Uses the same bigMin floor as the trophy above.
  const BIG_SALE_WINDOW_MIN = 15;
  function recentBigSales_() {
    // Transaction stamps are local-time strings, so build the cutoff as the same kind of string
    // and compare lexicographically — the same trick the sinceTs cursor uses.
    const cutMs = Utilities.formatDate(
      new Date(Date.now() - BIG_SALE_WINDOW_MIN * 60 * 1000), STORE_TZ, "yyyy-MM-dd'T'HH:mm:ss");
    const out = [];
    for (let i = txns.length - 1; i >= 0 && out.length < 10; i--) {
      const tx = txns[i];
      const ts = tx.transactionDateLocalTime || tx.transactionDate || '';
      if (ts < cutMs) break;                       // txns are chronological — nothing older qualifies
      if (txTotal_(tx) < bigMin) continue;
      if (gxIsExcluded_(txEmployee_(tx))) continue;
      out.push(makeTicker_(tx));
    }
    return out;                                    // newest first
  }
  const bigSales = isPreOpen ? [] : recentBigSales_();

  // Latest transaction timestamp — used as cursor for incremental polls
  const latestTxnTs = txns.length > 0
    ? (txns[txns.length - 1].transactionDateLocalTime || txns[txns.length - 1].transactionDate || '')
    : '';

  // sinceTs: lightweight delta response (only new transactions + updated totals)
  const sinceTs = params && params.sinceTs;
  if (sinceTs) {
    // Pre-open: no new transactions arriving — return updated labels/goal only
    const newTxns = isPreOpen ? [] : txns
      .filter(tx => (tx.transactionDateLocalTime || tx.transactionDate || '') > sinceTs)
      .filter(tx => !gxIsExcluded_(txEmployee_(tx)))
      .reverse();   // newest first for ticker display
    return {
      isUpdate:          true,
      isPreOpen:         isPreOpen,
      revenue:           agg.sales,
      transactions:      agg.transactions,
      avgOrderValue:     agg.avgOrderValue,
      avgUPT:            agg.avgUPT,
      totalDiscounts:    agg.totalDiscounts,
      discountRate:      agg.discountRate,
      pctToGoal:         pctToGoal,
      pace:              pace,
      projectedRevenue:  projectedRevenue,
      goal:              dailyGoal,
      toGo:              (storeClosed || isPreOpen) ? Math.max(0, dailyGoal - agg.sales) : Math.max(0, dailyGoal - agg.sales),
      timeRemainingLabel: timeRemainingLabel,
      latestTxnTs:       latestTxnTs,
      newTicker:         newTxns.map(makeTicker_),
      hourly:            hourly,
      topSale:           topSale,
      bigSales:          bigSales,
      // Remote reload signal. It rides the DELTA response as well as the full one, and this is the
      // copy that actually does the work: the full response is cached 55s, the delta poll is not,
      // so a kiosk sitting on one store all day sees a bump within one poll. See bumpKioskRefresh_.
      refreshToken:      kioskRefreshToken_(store.slug),
      /* NO SPIFF LINK HERE ANY MORE (removed 2026-10-09). This delta used to carry `spiffKioskUrl`
         so a rotated SPIFF token reached a painted kiosk within one poll — which mattered while
         the popup FRAMED SPIFF's store.html. The frame went on 2026-09-17: the popup draws
         Leaderboard's own board from the published SPIFF payload and reads no URL, so the field
         had no reader left in this repo, its tests or fixtures, or in any other GX repo, and it
         cost a GX Core kv read on every 60s poll of every kiosk. spiffKioskUrl_ (spiff.gs) still
         builds the link for the `spiffdiag` route; the link people open by hand comes from
         SPIFF's own Settings → Kiosk links. */
    };
  }

  // Full response: ticker seed = last 10 transactions newest-first (exclude excluded employees)
  const recentTxns = txns.slice().reverse()
    .filter(tx => !gxIsExcluded_(txEmployee_(tx)))
    .slice(0, 10);
  const ticker = recentTxns.map(makeTicker_);

  const result = {
    storeSlug:          store.slug,
    storeName:          store.name,
    goal:               dailyGoal,
    revenue:            agg.sales,
    pctToGoal:          pctToGoal,
    pace:               pace,
    projectedRevenue:   projectedRevenue,
    toGo:               Math.max(0, dailyGoal - agg.sales),
    timeRemainingLabel: timeRemainingLabel,
    isPreOpen:          isPreOpen,
    dayFrac:            r3_(dayFrac),
    // The DOW-weighted position the pace VALUE above is measured against, plus the curve
    // it came from. The client needs the shape, not just the number: it redraws the pace
    // marker every render so the line glides, and it cannot do that from a value that is
    // up to 5 minutes stale. Without these the marker falls back to linear clock time --
    // which is what made the gauge disagree with its own pace percentage.
    expectedFrac:       r3_(expectedFrac),
    hourShape:          getHourlyDistCached_(store) || null,
    transactions:       agg.transactions,
    avgOrderValue:      agg.avgOrderValue,
    avgUPT:             agg.avgUPT,
    totalDiscounts:     agg.totalDiscounts,
    discountRate:       agg.discountRate,
    onShift:            onShift,
    hourly:             hourly,
    hourlyTargets:      hourlyTargets,
    ticker:             ticker,
    topSale:            topSale,
    bigSales:           bigSales,
    latestTxnTs:        latestTxnTs,
    lastUpdated:        new Date().toISOString(),
    refreshToken:       kioskRefreshToken_(store.slug),
    /* No `spiffKioskUrl` on this response either (removed 2026-10-09) — see the note on the
       delta response above. The kiosk's SPIFF button is decided by Settings → Include SPIFF and
       opens Leaderboard's own board; it never needed a link to exist. */
  };

  // Store in GAS cache for 55 seconds (full loads only — sinceTs polls bypass this)
  if (!isSincePoll) {
    try {
      const scriptCache = CacheService.getScriptCache();
      scriptCache.put('storeToday:' + store.slug, JSON.stringify(result), STORE_TODAY_TTL_S);
    } catch(e) {}
  }

  return result;
}

function getStoreLeaderboard(store, params) {
  // Cache full responses for 55 seconds so morning warmup + repeated kiosk loads
  // don't each pay the full Dutchie fetch cost.
  const scriptCache = CacheService.getScriptCache();
  const lbCacheKey  = 'storeLB:' + store.slug;
  const lbHit       = scriptCache.get(lbCacheKey);
  if (lbHit) {
    try { return JSON.parse(lbHit); } catch(e) {}
  }

  const { hour: nowHour } = ptHourNow_();
  const isPreOpen = nowHour < STORE_OPEN_HOUR;

  // Pre-open: show yesterday's leaderboard so openers can see closing staff results
  const todayR = getDateRange_('today');
  const todayStartMs = ptDateToUtcMs_(ptNow_().dateStr);
  const ydayRange = {
    fromUTC: new Date(todayStartMs - 24 * 60 * 60 * 1000).toISOString(),
    toUTC:   new Date(todayStartMs - 1).toISOString(),
  };
  const fetchRange = isPreOpen ? ydayRange : todayR;

  const txns = fetchStoreTransactions_(store.slug, fetchRange.fromUTC, fetchRange.toUTC);
  const agg  = aggregateTransactions_(txns);
  const today = todayR.toLocal;   // always use real today for streak date tracking

  // Load streaks — only write updates when showing real today data
  const props     = PropertiesService.getScriptProperties();
  const streaks   = JSON.parse(props.getProperty(GC_STREAKS_KEY) || '{}');
  const yesterday = fmtDate_(new Date(todayStartMs - 24 * 60 * 60 * 1000));

  // Drop anyone GX Core says is gone BEFORE ranking, so the ranks read 1..n over people who are
  // actually here. This list feeds the kiosk's ranked staff grid and was the one current-period
  // surface with no status filter at all -- a retired budtender still active in Dutchie ranked
  // normally on it. Store crew is deliberately NOT filtered here: a covering budtender's sales are
  // this store's sales today and belong on today's board. Only the weekly trophies are gated on
  // whose store it is -- see getStoreBadges.
  const empList = Object.values(agg.byEmployee)
    .filter(emp => !gxIsExcluded_(emp))
    .sort((a, b) => b.sales - a.sales);

  // Keys for employees who transacted today — used to detect absent employees below
  const activeKeys = new Set();

  empList.forEach(function(emp) {
    const key = store.slug + ':' + emp.name.toLowerCase().replace(/\s+/g, '_');
    activeKeys.add(key);
    const s = streaks[key] || { days: 0, lastDate: '' };

    if (s.lastDate === yesterday) {
      // Consecutive day — extend streak
      s.days     = (s.days || 0) + 1;
      s.lastDate = today;
    } else if (s.lastDate !== today) {
      // Gap in attendance — reset to 1 (today counts as day 1)
      s.days     = 1;
      s.lastDate = today;
    }
    streaks[key] = s;
    emp._streak  = s.days;
  });

  // Break streaks for roster members who had no transactions today.
  // Without this pass an absent employee's streak would persist indefinitely.
  (getEmployeeRoster_()[store.slug] || []).forEach(function(p) {
    const key = store.slug + ':' + (p.name || '').toLowerCase().replace(/\s+/g, '_');
    if (activeKeys.has(key)) return;          // already updated above
    const s = streaks[key];
    if (!s) return;                           // no history yet, nothing to break
    // If their last sale was before yesterday, their streak is broken
    if (s.lastDate && s.lastDate < yesterday) {
      s.days     = 0;
      s.lastDate = '';                        // cleared so next active day starts at 1
      streaks[key] = s;
    }
  });

  // Only persist streak updates when showing live today data
  if (!isPreOpen) props.setProperty(GC_STREAKS_KEY, JSON.stringify(streaks));

  // Compute "leading since" — walk txns chronologically, find when the
  // current day-leader last took the #1 spot and hasn't lost it since.
  const leaderName    = empList.length > 0 ? empList[0].name : '';
  const leaderKey     = leaderName.toLowerCase().replace(/\s+/g, '_');
  const runningTotals = Object.create(null);
  let   currentLeader = null;
  let   leadingSinceTs = '';

  txns.forEach(function(tx) {
    const emp    = txEmployee_(tx);
    const empKey = emp.name.toLowerCase().replace(/\s+/g, '_');
    if (!empKey || emp.name === 'Unknown') return;
    runningTotals[empKey] = (runningTotals[empKey] || 0) + txTotal_(tx);

    // Who's leading right now?
    let topKey = null, topAmt = 0;
    Object.entries(runningTotals).forEach(([k, v]) => {
      if (v > topAmt) { topAmt = v; topKey = k; }
    });

    if (topKey && topKey !== currentLeader) {
      currentLeader = topKey;
      if (topKey === leaderKey) {
        leadingSinceTs = tx.transactionDateLocalTime || tx.transactionDate || '';
      }
    }
  });

  // Format "2026-05-22T13:34:05.000" → "1:34 PM"
  function fmtLeadingSince_(tsStr) {
    if (!tsStr || tsStr.length < 16) return '';
    const h = parseInt(tsStr.substring(11, 13), 10);
    const m = parseInt(tsStr.substring(14, 16), 10);
    if (isNaN(h) || isNaN(m)) return '';
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12  = h % 12 || 12;
    return h12 + ':' + (m < 10 ? '0' : '') + m + ' ' + ampm;
  }

  const leaderLeadingSince = fmtLeadingSince_(leadingSinceTs);

  // Personal stretch targets — computed from 28-day history, cached per day
  const dailyGoal   = getDailyGoal_(store.slug);
  const empTargets  = computeEmpTargets_(store.slug, dailyGoal);
  const fallbackTgt = dailyGoal > 0 ? Math.round(dailyGoal / 4) : 0;

  const _storeNicknames = getNicknames_(store);

  // SPIFF sell-through for this store's crew, joined on the Dutchie employee id that both
  // sides already carry. Wrapped: SPIFF is a separate app and this is the all-staff kiosk —
  // if it is down, cards render without a SPIFF row rather than not rendering at all.
  let _spiff = { ok: false, byId: {}, programs: [] };
  // Today's sales go in too, so SPIFF units rung since SPIFF's last hourly count show now. Pre-open
  // these are YESTERDAY's sales, which SPIFF has long since counted, so they are not passed.
  try { _spiff = spiffForStore_(store, isPreOpen ? null : txns); } catch (e) { Logger.log('spiffForStore_ failed: ' + e); }

  // The SPIFF panel names people the way their cards do: nickname applied, joined on the Dutchie
  // id. Roster first, then today's sellers, so someone in a program who has not rung a sale today
  // is still named, and today's list wins where the two disagree. SPIFF's own spelling is the
  // fallback for anyone neither list knows.
  const _spiffNames = Object.create(null);
  (getEmployeeRoster_()[store.slug] || []).concat(empList).forEach(e => {
    if (e && e.id && e.name) _spiffNames[String(e.id)] = applyNickname_(e.name, _storeNicknames);
  });
  const spiffPrograms = (_spiff.programs || []).map(p => Object.assign({}, p, {
    people: p.people.map(x => ({
      name:   _spiffNames[x.employee_id] || x.name,
      units:  x.units,
      target: x.target,
      hit:    x.hit,
      earned: x.earned,
    })),
  }));

  const staff = empList.map((emp, i) => {
    const nameKey = nameToKey_(emp.name);  // canonical key before nickname — matches settings page
    const target  = empTargets[emp.name.toLowerCase().replace(/\s+/g, '_')] || fallbackTgt;
    return {
      rank:          i + 1,
      initials:      emp.initials,
      name:          applyNickname_(emp.name, _storeNicknames),
      nameKey:       nameKey,   // pre-nickname key for avatar config lookup
      sales:         emp.sales,
      transactions:  emp.transactions,
      avgOrderValue: emp.avgOrderValue,
      avgUPT:        emp.avgUPT || 0,
      discountRate:  emp.discountRate,
      streakDays:    emp._streak != null ? emp._streak : 1,
      leadingSince:  i === 0 ? leaderLeadingSince : '',
      target:        target,
      // null when SPIFF has no row for this person — which is NOT the same as a row at zero.
      // Someone at 0 of 5 still gets a card row; only "no program at all" is absent.
      spiff:         _spiff.byId[String(emp.id || '')] || null,
      note:          null,
    };
  });

  // Build onShift roster: employees active today (on) + roster-only employees (off)
  // Mirrors the same logic in getStoreToday so _onShift stays fresh on lb refresh.
  const activeNames  = new Set(empList.map(e => e.name.toLowerCase()));
  const onShiftActive = empList.map(emp => ({
    initials: emp.initials,
    name:     applyNickname_(emp.name, _storeNicknames),
    nameKey:  nameToKey_(emp.name),   // pre-nickname key for avatar config lookup
    status:   'on',
    sales:    emp.sales,
    note:     null,
  }));
  // Same store-crew gate as getStoreToday — see the note there. Both have to apply it or the
  // 5-minute leaderboard refresh would put the ghost cards straight back on the board.
  const onShiftRoster = (getEmployeeRoster_()[store.slug] || [])
    .filter(e => !activeNames.has(e.name.toLowerCase()) && !gxIsExcluded_(e)
                 && gxBelongsToStore_(e, store))
    .map(e => ({
      initials: e.initials,
      name:     applyNickname_(e.name, _storeNicknames),
      nameKey:  nameToKey_(e.name),   // pre-nickname key for avatar config lookup
      status:   'off',
      sales:    0,
      note:     null,
    }));
  const onShift = onShiftActive.concat(onShiftRoster);

  const result = {
    storeSlug:    store.slug,
    storeName:    store.name,
    date:         today,
    staff:        staff,
    onShift:      onShift,
    lastUpdated:  new Date().toISOString(),
    avatarConfigs: getAvatarConfigs_(),
    /* ONE SWITCH (Sky, 2026-09-10). Settings → Include SPIFF now controls the kiosk's SPIFF
       button as well as the card rows, so the kiosk has to be told the setting itself: an empty
       program list cannot say whether SPIFF is off or simply has nothing running. spiffOk is
       false when the setting is on but the numbers could not be read, so the panel can say that
       instead of claiming no SPIFF is running. */
    spiffOn:       spiffShowEnabled_(),
    spiffOk:       !!_spiff.ok,
    spiffPrograms: spiffPrograms,
  };

  // Store in GAS cache for 55 seconds (same window as storetoday)
  try { scriptCache.put(lbCacheKey, JSON.stringify(result), STORE_TODAY_TTL_S); } catch(e) {}

  return result;
}

/* ── THE TROPHIES ARE A WEEKLY FACT AND WERE BEING REBUILT EVERY MINUTE ──────────────────────────
 *
 * getStoreToday and getStoreLeaderboard have each cached their response for 55 seconds since they
 * were written. This one never cached anything, and it is the MOST expensive of the three: today
 * is one day of transactions, the trophies are the whole week to date — up to seven days of
 * detailed rows downloaded from Dutchie, aggregated, and then used to pick six winners whose names
 * change on the order of hours.
 *
 * Nothing noticed because the cost is invisible from the client: it is one JSONP call either way.
 * What it actually spends is a slot against the 30-simultaneous-execution cap every GX app shares
 * as one Google account — the cap that pinned the whole suite at 114 executions on 2026-09-15.
 *
 * TEN MINUTES, and the number is chosen against what the data can do rather than what feels safe.
 * A trophy flips when one person overtakes another on a week-to-date average, which no ten minutes
 * of a shift decides. The kiosk's own client cache is already three minutes, so a board is never
 * showing these to the second anyway, and the "Refresh now" button drops this key with the other
 * two (see bustKioskCache_) so a screen that looks wrong can still be made current by hand.
 *
 * Keyed by PERIOD as well as store: the route takes a period parameter, and a key that ignored it
 * would serve a week's trophies under a month's heading.
 */
var STORE_BADGES_TTL_S = 600;   // 10 minutes

/** The key aggregateTransactions_ files an employee under; a trophy carries it so a drill-down can find the same person. */
function badgeEmpKey_(name) { return String(name || '').toLowerCase().replace(/\s+/g, '_'); }

function getStoreBadges(store, params) {
  const period = (params && params.period) || 'week';

  const scriptCache = CacheService.getScriptCache();
  const badgeKey    = 'storeBadges:' + store.slug + ':' + period;
  const badgeHit    = scriptCache.get(badgeKey);
  if (badgeHit) {
    try { return JSON.parse(badgeHit); } catch (e) {}
  }
  /** Cache on the way out. Both return paths go through here — including the no-eligible-staff one,
   *  which costs exactly the same week-wide fetch to discover and so is exactly as worth keeping. */
  const done = function (result) {
    try { scriptCache.put(badgeKey, JSON.stringify(result), STORE_BADGES_TTL_S); } catch (e) {}
    return result;
  };

  const range  = getDateRange_(period === 'week' ? 'wtd' : period);
  const txns   = fetchStoreTransactions_(store.slug, range.fromUTC, range.toUTC);
  const agg    = aggregateTransactions_(txns);

  // Who can hold one of THIS store's trophies. Three gates, in order:
  //   1. at least 3 transactions this week -- a single shift should not win an average
  //   2. GX Core does not say they are gone (retired / merged / deleted)
  //   3. this is their store, per Crew's home_store
  // Gate 3 is the Zach B fix: he is Baseline's and was appearing on Center's "This Week's Trophies"
  // because badges were awarded purely on who rang transactions here, with no notion of whose crew
  // they are. His sales at Center still count toward Center's revenue and still show on today's
  // board -- he just does not carry Center's award. gxBelongsToStore_ fails open, so a person GX
  // Core has no home_store for, or a cold store registry, leaves this exactly as it was.
  const emps = Object.values(agg.byEmployee)
    .filter(e => e.transactions >= 3)
    .filter(e => !gxIsExcluded_(e))
    .filter(e => gxBelongsToStore_(e, store));

  if (emps.length === 0) {
    return done({
      storeSlug: store.slug, storeName: store.name,
      period:    period,     badges:    [],
      lastUpdated: new Date().toISOString(),
    });
  }

  const badges = [];

  const best = (arr, fn) => arr.reduce((b, e) => fn(e) > fn(b) ? e : b, arr[0]);
  const worst = (arr, fn) => arr.reduce((b, e) => fn(e) < fn(b) ? e : b, arr[0]);

  // 💰 AOV Avenger — highest average order value
  const aovKing = best(emps, e => e.avgOrderValue);
  badges.push({
    id: 'aov-avenger', icon: '💰', label: 'AOV Avenger', type: 'gold',
    winner: aovKing.name,   // full name — frontend matches by name, not first name
    winnerKey: badgeEmpKey_(aovKing.name),
    detail: '$' + aovKing.avgOrderValue + ' avg ticket',
  });

  // 👑 Upsell King — highest avg items per ticket
  const uptKing = best(emps, e => e.avgUPT);
  badges.push({
    id: 'upsell-king', icon: '👑', label: 'Upsell King', type: 'gold',
    winner: uptKing.name,
    winnerKey: badgeEmpKey_(uptKing.name),
    detail: uptKing.avgUPT + ' items/ticket',
  });

  // 🧼 Cleanest Receipts — lowest discount rate (min 10 txns)
  const cleanEmps = emps.filter(e => e.transactions >= 10);
  if (cleanEmps.length > 0) {
    const cleanest = worst(cleanEmps, e => e.discountRate);
    badges.push({
      id: 'cleanest', icon: '🧼', label: 'Cleanest Receipts', type: 'silver',
      winner: cleanest.name,
    winnerKey: badgeEmpKey_(cleanest.name),
      detail: Math.round(cleanest.discountRate * 100) + '% discount rate',
    });
  }

  // 🔥 Top Sales — most total revenue
  const topSales = best(emps, e => e.sales);
  badges.push({
    id: 'top-sales', icon: '🔥', label: 'Top Sales', type: 'gold',
    winner: topSales.name,
    winnerKey: badgeEmpKey_(topSales.name),
    detail: '$' + Math.round(topSales.sales).toLocaleString() + ' this week',
  });

  // 🤝 The Closer — most transactions
  const closer = best(emps, e => e.transactions);
  badges.push({
    id: 'the-closer', icon: '🤝', label: 'The Closer', type: 'silver',
    winner: closer.name,
    winnerKey: badgeEmpKey_(closer.name),
    detail: closer.transactions + ' tickets',
  });

  // 🎯 Transaction King — most individual items sold across all transactions
  //    (distinct from The Closer = ticket count, and Upsell King = avg UPT)
  const volumeKing = best(emps, e => e.items);
  badges.push({
    id: 'txn-king', icon: '🎯', label: 'Transaction King', type: 'silver',
    winner: volumeKing.name,
    winnerKey: badgeEmpKey_(volumeKing.name),
    detail: volumeKing.items + ' items sold',
  });

  // Apply nicknames to all badge winners
  const _badgeNicks = getNicknames_(store);
  badges.forEach(function(b) {
    if (b.winner) b.winner = applyNickname_(b.winner, _badgeNicks);
  });

  return done({
    storeSlug:   store.slug,
    storeName:   store.name,
    period:      period,
    badges:      badges,
    lastUpdated: new Date().toISOString(),
  });
}

/* ── TROPHY DRILL-DOWN (Mike Kettler, 2026-11-02) ────────────────────────────────────────────────
 * "Is it 3 transactions or 30?" Tapping a trophy shows the holder's week, day by day and ticket by
 * ticket, so the number on the trophy can be checked before anyone sends congratulations.
 *
 * The headline is recomputed by aggregateTransactions_ over the SAME retail-only, week-to-date rows
 * the trophy was picked from, so the drill-down cannot disagree with the trophy by construction.
 * No customer data and no pay: net ticket, item count and discount only, the same things the
 * trophies are built from.
 */
var BADGE_DETAIL_MAX_TICKETS = 150;

function buildBadgeDetail_(txns, empKey, badgeId) {
  var mine = (txns || []).filter(function (tx) { return badgeEmpKey_(txEmployee_(tx).name) === empKey; });
  var agg  = aggregateTransactions_(mine);
  var me   = agg.byEmployee[empKey] || { name: '', transactions: 0, sales: 0, items: 0, avgOrderValue: 0, avgUPT: 0, discountRate: 0 };
  var metrics = {
    'aov-avenger': { label: 'Average ticket',   value: '$' + me.avgOrderValue },
    'upsell-king': { label: 'Items per ticket', value: String(me.avgUPT) },
    'cleanest':    { label: 'Discount rate',    value: Math.round(me.discountRate * 100) + '%' },
    'top-sales':   { label: 'Sales this week',  value: '$' + Math.round(me.sales).toLocaleString('en-US') },
    'the-closer':  { label: 'Tickets',          value: String(me.transactions) },
    'txn-king':    { label: 'Items sold',       value: String(me.items) },
  };
  var rows = mine.map(function (tx) {
    var ts = String(tx.transactionDateLocalTime || tx.transactionDate || '');
    return { date: ts.substring(0, 10), time: ts.substring(11, 16),
             net: r2_(txTotal_(tx)), items: txItems_(tx), discount: r2_(txDiscountBudtender_(tx)) };
  }).sort(function (a, b) { return (b.date + b.time) < (a.date + a.time) ? -1 : 1; });
  var byDay = {};
  rows.forEach(function (r) {
    var d = byDay[r.date] || (byDay[r.date] = { date: r.date, tickets: 0, sales: 0, items: 0 });
    d.tickets += 1; d.sales = r2_(d.sales + r.net); d.items += r.items;
  });
  var days = Object.keys(byDay).sort().reverse().map(function (k) { return byDay[k]; });
  return {
    ok: true, badgeId: badgeId, holder: me.name,
    metric: metrics[badgeId] || null,
    tickets: me.transactions, sales: r2_(me.sales), items: me.items,
    days: days, txns: rows.slice(0, BADGE_DETAIL_MAX_TICKETS), truncated: rows.length > BADGE_DETAIL_MAX_TICKETS,
  };
}

function getBadgeDetail(store, params) {
  var empKey  = badgeEmpKey_(params && params.emp);
  var badgeId = String((params && params.badge) || '');
  if (!empKey) return { ok: false, error: 'emp required' };
  var cache = CacheService.getScriptCache();
  var key   = 'badgeDetail:' + store.slug + ':' + empKey + ':' + badgeId;
  var hit   = cache.get(key);
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  var range = getDateRange_('wtd');
  var out   = buildBadgeDetail_(fetchStoreTransactions_(store.slug, range.fromUTC, range.toUTC), empKey, badgeId);
  var nicks = getNicknames_(store);
  out.holder = applyNickname_(out.holder, nicks);
  try { cache.put(key, JSON.stringify(out), STORE_BADGES_TTL_S); } catch (e) {}
  return out;
}

/* ── ONE CALL FOR THE WHOLE KIOSK BOARD ──────────────────────────────────────────────────────────
 *
 * The kiosk used to assemble its board client-side out of three separate JSONP calls fired
 * together — storetoday, storeleaderboard, storebadges. That is three of everything: three trips
 * over Google's /exec second hop, three auth checks, three store lookups, and three independent
 * Dutchie downloads. This returns the same three payloads, under the same three keys, from one
 * request.
 *
 * WHY IT IS NOT JUST ABOUT ROUND TRIPS. getStoreToday and getStoreLeaderboard both ask Dutchie for
 * THE SAME WINDOW — getDateRange_('today') runs PT-midnight to PT-end-of-day, so the two requests
 * are byte-identical, not merely overlapping. Fired as separate executions they were two downloads
 * of the same day. Inside withTxnMemo_ the second is answered from the first, which is the same
 * saving the director build already takes (see the note on withTxnMemo_ in dutchie_fetch.gs).
 * Badges are a WIDER window (week to date) so they do not share that download; their saving is the
 * response cache added above, which is the bigger one for them.
 *
 * Sales measured the second hop on 2026-09-15: 6 of 174 requests fired SIX-WIDE (3.4%) do not fail,
 * they HANG, 11-60 seconds.
 *
 * "Three calls is three rolls of that die" was the original argument here and it is WRONG — noted
 * 2026-09-17, do not restore it. Two independent six-wide libversion runs that day each put every
 * stall they saw inside a SINGLE round, all six requests of it, every other round clean
 * (p ≈ 1.6e-10 if per-request draws were independent). The endpoint goes away for ~27 seconds and
 * everything in flight dies together, so three calls in one load are not three independent rolls:
 * a board either misses the window entirely or loses all three. Bundling does not cut the odds of
 * being hit.
 *
 * It is still right, for the reason below and one more: three calls hold three of the account's 30
 * simultaneous execution slots for the whole stall instead of one, so the old shape made a bad
 * window worse for every other app. Same conclusion, a different and more honest mechanism.
 *
 * Six-wide is the right condition to quote here because six-wide is the shape a load fires. It is
 * also the whole claim: those 174 were authenticated store-month pulls rather than `libversion`, so
 * Apps Script's own work sits inside every timing, and the wider sweeps in the same run were firing
 * at this account's 30-simultaneous-execution cap on their own — our queueing, not a higher
 * per-request loss rate. Do not restate it as "10%" or average it into "3-10%". (Reconciled from
 * the raw timings 2026-09-17; ledger in greencross-sales/CLAUDE.md under v2.597.)
 *
 * ── A FAILED PART MUST NOT KILL THE BOARD, and this is the sharp edge ───────────────────────────
 * Before this route, a storebadges that threw cost the kiosk its trophy row and nothing else:
 * today and the leaderboard were separate requests and answered normally. Let a throw out of here
 * and doGet's catch turns the WHOLE bundle into { ok:false }, kioskDataError_ refuses to paint, and
 * a failed trophy row blanks the board in front of the shop. That is a strictly worse kiosk than
 * the one we started with, and it is the default behavior unless this is written deliberately.
 *
 * So each part is built inside its own try, and a failure becomes { ok:false, error } IN THAT SLOT
 * — the exact shape the router's catch produces for a single route today, which is what makes the
 * two client-side gates keep working unchanged:
 *   · kioskDataError_ vets `today` alone, so a failed badges still paints a board;
 *   · _isErrorPayload scans one level for any part reporting ok:false, so a bundle with a failed
 *     part is still RETURNED and painted but is never written to localStorage — no half-true board
 *     survives to be served off disk at 4am.
 * Both of those already existed and both are asserted against this shape in
 * tests/kiosk_one_call_test.js.
 *
 * FAILURES ARE NOT MEMOIZED (see withTxnMemo_), so a Dutchie blip that loses `today` does not also
 * poison the leaderboard's own attempt — it asks again, exactly as it did when they were separate
 * requests.
 */
function getKioskAll_(store, params) {
  return withTxnMemo_(function () {
    // A bundle is always the FULL board. sinceTs is the ticker poll's delta cursor and would turn
    // getStoreToday's reply into an increment, which nothing on this path knows how to paint.
    const sub = {};
    Object.keys(params || {}).forEach(function (k) {
      if (k !== 'sinceTs' && k !== 'callback') sub[k] = params[k];
    });

    // One read, not two. The router asked getEomCurrent_() separately for today and for the
    // leaderboard; it is the same answer to the same question within one request.
    let eomKey = null;
    try { eomKey = (getEomCurrent_() || {}).employeeKey || null; }
    catch (e) { Logger.log('[kioskall] eom lookup failed: ' + e); }

    const part = function (name, fn) {
      try {
        const out = fn();
        if (out && typeof out === 'object') return out;
        return { ok: false, error: name + ' returned no data' };
      } catch (e) {
        // scrubSecrets_ at SOURCE: an unreachable host throws the whole URL, secret and all, and
        // this string is rendered in the kiosk's error banner. See scrubSecrets_ in dutchie_proxy.gs.
        const why = scrubSecrets_((e && e.message) || String(e));
        Logger.log('[kioskall] ' + store.slug + ' ' + name + ' failed: ' + why);
        return { ok: false, error: why };
      }
    };

    const today = part('today', function () { return getStoreToday(store, sub); });
    if (today.ok !== false) today.eomKey = eomKey;

    const leaderboard = part('leaderboard', function () { return getStoreLeaderboard(store, sub); });
    if (leaderboard.ok !== false) leaderboard.eomKey = eomKey;

    const badges = part('badges', function () {
      return getStoreBadges(store, { period: sub.period || 'week' });
    });

    // The keys are the client's existing bundle contract — fetchKioskAll assembled exactly this
    // shape, and paintStale / normalizeKioskData_ / _isErrorPayload all read it.
    return { today: today, leaderboard: leaderboard, badges: badges };
  });
}

// ============================================================
// PLAN MANAGEMENT
// ============================================================

/**
 * HTTP endpoint: set a daily/monthly goal for one store.
 * POST params: store (slug), daily (number), monthly (number)
 * Example: ?action=setplan&token=...&store=baseline&daily=8500&monthly=255000
 */
function setStorePlan(params) {
  if (!params.store) return { ok: false, error: 'store param required' };
  const store = STORES.find(s => s.slug === params.store);
  if (!store) return { ok: false, error: 'Unknown store: ' + params.store };

  const plans = getStorePlans_();
  plans[params.store] = plans[params.store] || {};

  if (params.daily)   plans[params.store].daily   = Number(params.daily);
  if (params.monthly) plans[params.store].monthly = Number(params.monthly);

  PropertiesService.getScriptProperties().setProperty(GC_STORE_PLANS_KEY, JSON.stringify(plans));
  Logger.log('Plan updated: ' + params.store + ' → ' + JSON.stringify(plans[params.store]));
  return { ok: true, store: params.store, plan: plans[params.store] };
}

// ============================================================
// AVATAR CONFIG
// ============================================================

/**
 * Resolves avatarConfigs against a roster employee list.
 * Dutchie transaction data often uses a single display name (e.g. "Sunshine") while the
 * roster stores the full legal name (e.g. "Maria Sunshine" → key "maria_sunshine").
 * Tries the full roster key first, then each individual segment, so "sunshine" config
 * is found regardless of which position it occupies in the roster key.
 * Returns a new map keyed by roster emp.key so callers can do a direct lookup.
 */
function resolveAvatarConfigs_(employees, rawConfigs) {
  /* No prototype, and this one is the most reachable in the app. It looks up rawConfigs by an
     EMPLOYEE-DERIVED key and, failing that, by each underscore-separated SEGMENT of that key — so a
     name segment of "constructor" or "__proto__" returns the inherited member and a FUNCTION lands
     where an avatar config JSON string belongs. The segment loop is what widens it: a whole key would
     have to match, a segment only has to appear. Same class pricecards found in their counters and
     spiff found dropping budtenders out of a merge entirely. */
  var resolved = Object.create(null);
  (employees || []).forEach(function(emp) {
    var key = emp.key;
    // 1. Exact match
    var cfg = rawConfigs[key] || null;
    // 2. Try each name segment (handles first-name-only keys saved from kiosk)
    if (!cfg) {
      var segments = key.split('_');
      for (var i = 0; i < segments.length; i++) {
        if (rawConfigs[segments[i]]) { cfg = rawConfigs[segments[i]]; break; }
      }
    }
    if (cfg) resolved[key] = cfg;
  });
  return resolved;
}

/** Returns the full avatar config map { nameKey: configObject }. */
/**
 * Avatar configs, keyed by nameKey. GX Core only — Crew and #/avatar are both EDITORS of it.
 *
 * The local GC_AVATAR_CONFIGS_JSON fallback is gone. It made the migration lossless, but a value
 * that lived only here could not be removed from Crew: clearing it there just let the local copy
 * resurface, because "Core has nothing" and "Core has not been told" looked identical. The two
 * local-only avatars (Zachary Rodriguez, Tyson Farris) were backfilled into Core first.
 *
 * A `seed` is stamped INTO avatar_config, pinned to employee_number, so a rename cannot regenerate a
 * different face. Crew used to do that stamping and this app did not, which is why it now happens in
 * GXCore.setAvatar for every writer (Core v225). Pass the config through untouched so it is honored.
 */
function getAvatarConfigs_() {
  var out = Object.create(null);
  try {
    var recs = gxAllRecs_();
    Object.keys(recs).forEach(function (k) {
      if (recs[k].avatarConfig) out[k] = recs[k].avatarConfig;
    });
  } catch (e) { gxRosterWarn_(e); }
  return out;
}

/**
 * THE ONLY ROUTED AVATAR WRITE: check the person's own OLCC permit with GX Core, then write — one
 * server call, one employee_id for both. Decided 2026-10-30 (Sky) after a face was changed from the
 * kiosk without its owner knowing.
 *
 * body: { nameKey, config (JSON string; '' or missing = remove the face), permit }
 *
 * The employee_id verified IS the employee_id written: it is resolved here from nameKey, once, so
 * someone cannot unlock with their own permit and write another person's face. Nothing is cached and
 * the browser is handed no token — only state, attempts_left and minutes.
 *
 * Anything but { ok:true, state:'match' } refuses, including a throw. ok:false from Core means NOTHING
 * WAS DECIDED: say "couldn't check", never "wrong number" (code 'unavailable', no guess spent).
 * The typed value is passed to Core and nowhere else: not logged, not stored, not in any error text.
 */
function avatarWriteWithPermit_(body, auth) {
  var nameKey = String((body && body.nameKey) || '');
  if (!nameKey) return { ok: false, error: 'nameKey required' };
  var configStr = (body && body.config) ? String(body.config) : '';
  if (configStr) {
    try { JSON.parse(configStr); } catch (e) { return { ok: false, error: 'Invalid config JSON' }; }
  }
  var typed = String((body && body.permit) || '').trim();
  if (!typed) return { ok: false, code: 'permit_missing', error: 'Enter the permit number first.' };

  // byKey is only the 30-day SALES roster; corporate staff who never ring a sale (Sky, Tawny, Mike)
  // are in byCoreKey, indexed under both their legal and their display name.
  var roster = gxRoster_();
  var rec = (roster.byKey || {})[nameKey] || (roster.byCoreKey || {})[nameKey];
  if (!rec || !rec.employeeId) {
    return { ok: false, error: 'No GX Core employee matches "' + nameKey + '". Avatars are stored ' +
             'on the employee record now; ask Crew to add this person to the roster.' };
  }
  var secret =PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) return { ok: false, code: 'unavailable', error: 'Couldn\'t check the permit, try again.' };

  var v;
  try {
    v = GXCore.verifyPermit(secret, rec.employeeId, typed, { by: 'performance' });
  } catch (e) {
    v = null;   // never echo e: it could carry the request
  }
  if (!v || v.ok !== true) {
    return { ok: false, code: 'unavailable', error: 'Couldn\'t check the permit, try again.' };
  }
  if (v.state === 'match') {
    // by records that this person's permit unlocked the change and which login was used. The login
    // name only: never the permit value.
    var login = String((auth && auth.user) || '').replace(/[^a-zA-Z0-9_.@-]/g, '').slice(0, 40);
    return gxWriteAvatarToCore_(nameKey, configStr, rec, 'permit:' + rec.employeeId + (login ? ' via ' + login : ''));
  }
  if (v.state === 'no_match') {
    var left = Math.max(0, Number(v.attempts_left) || 0);
    if (v.locked_until_ms) return permitLockedReply_(v.locked_until_ms);
    return { ok: false, code: 'no_match', attempts_left: left,
             error: 'That permit number doesn\'t match. ' + left + (left === 1 ? ' try' : ' tries') + ' left.' };
  }
  if (v.state === 'locked') return permitLockedReply_(v.locked_until_ms);
  if (v.state === 'no_permit') {
    return { ok: false, code: 'no_permit',
             error: 'No permit is on file for this person. A manager should check Crew.' };
  }
  return { ok: false, code: 'unavailable', error: 'Couldn\'t check the permit, try again.' };
}

function permitLockedReply_(untilMs) {
  var mins = Math.max(1, Math.ceil((Number(untilMs) - Date.now()) / 60000));
  return { ok: false, code: 'locked', minutes: mins,
           error: 'Too many wrong tries. Locked for ' + mins + (mins === 1 ? ' minute.' : ' minutes.') };
}

/**
 * UNCHECKED avatar save. Not routed: doGet refuses saveavatar and doPost goes through
 * avatarWriteWithPermit_. Kept as the inner step so tests can reach it; do not call it from a route.
 * Expects params.nameKey (string) and params.config (JSON string of avatar config object).
 */
function saveAvatarConfig_(params) {
  if (!params.nameKey) return { ok: false, error: 'nameKey required' };
  var configStr = params.config;
  if (!configStr) return { ok: false, error: 'config required' };
  try { JSON.parse(configStr); } catch(e) {
    return { ok: false, error: 'Invalid config JSON: ' + e.message };
  }
  // Writes to GX CORE, not to a local copy. #/avatar is a second EDITOR (staff build their own
  // face; Crew can also set one) but there must only be one STORE — and, since Core v225, one WRITE:
  // GXCore.setAvatar. Writing locally is what let an avatar exist here and not in Crew, where it
  // then could not be changed or removed.
  return gxWriteAvatarToCore_(params.nameKey, configStr);
}

/**
 * Remove one employee's avatar config so they revert to showing initials.
 * Deletes every key that matches any segment of params.nameKey (handles the
 * first-name-only key mismatch between kiosk and roster).
 */
function clearAvatarConfig_(params) {
  if (!params.nameKey) return { ok: false, error: 'nameKey required' };
  // The old version also deleted single-segment variants ("sunshine" from "maria_sunshine") because
  // the local map had accumulated duplicate keys for one person. Keying on employee_id removes the
  // whole problem: there is exactly one row to clear.
  return gxWriteAvatarToCore_(params.nameKey, '');
}

/**
 * Write (or clear) one employee's avatar in GX Core, resolved from this app's nameKey.
 *
 * THE WRITE ITSELF IS NOT OURS ANY MORE. avatar_config lives on the GX Core employees row, and it
 * was being written from two apps — Crew and here — each wrapping gxUpsertEmployee in its own
 * read-merge-write. Same row, same field, two implementations that did not agree: Crew's pinned the
 * avatar seed to employee_number, retried lock contention and verified that a clear actually landed;
 * this one did none of those. Which behavior a staff member got depended on which app they happened
 * to be standing in front of. GXCore.setAvatar is that logic once, in the app that owns the row
 * (Core v225). Ownership is by LAYER: gx-theme renders, GX Core writes, Crew manages staff, and this
 * app keeps the kiosk entry point staff actually reach — #/avatar is not going away, and who may
 * edit whose avatar stays our decision.
 *
 * WHY THIS NO LONGER BUILDS A COMPLETE ROW. It used to, deliberately: a partial
 * {employee_id, avatar_config} under an old pin (patch-by-default only landed in Core v139, and this
 * app pinned v128 on 2026-08-20) ran the older build-from-scratch path, and gxWrite_ rebuilt every
 * column from those two keys — which is how a live employee record lost its name, home store, role,
 * Dutchie id and employee number in one avatar save that day. That reasoning was correct and is now
 * handled inside the library: setAvatar patches through gxUpsertEmployee, which treats '' as "leave
 * this column alone", and a removal passes clear='avatar_config' and then re-reads to confirm the
 * field is empty. The defense moved; it was not dropped. The pin still matters — setAvatar does not
 * exist before v225 — so re-pin AND deploy before assuming this call resolves.
 */
function gxWriteAvatarToCore_(nameKey, configStr, verifiedRec, by) {
  // verifiedRec is the record whose permit was just checked: write THAT employee, never a second lookup.
  var rec = verifiedRec || (gxRoster_().byKey || {})[nameKey];
  if (!rec || !rec.employeeId) {
    return { ok: false, error: 'No GX Core employee matches "' + nameKey + '". Avatars are stored ' +
             'on the employee record now; ask Crew to add this person to the roster.' };
  }
  var r;
  try {
    // employee_id, not the nameKey: setAvatar accepts either, but our roster already resolved this
    // person on the Dutchie id join, which a name match cannot get wrong. '' clears — setAvatar owns
    // the clear= mechanics and the verification, so do not special-case it here.
    r = GXCore.setAvatar(rec.employeeId, configStr || '', by || 'performance');
  } catch (e) {
    return { ok: false, error: 'GX Core write failed: ' + (e && e.message || e) };
  }
  if (!r || r.ok !== true) {
    return { ok: false, error: (r && r.error) || 'GX Core rejected the write',
             retryable: !!(r && r.retryable) };
  }
  gxRosterBust_();          // the roster cache, so the next read sees the new value
  gxBustDisplayCaches_();   // and the rendered staff lists, so the face changes on the next load
  Logger.log('[avatar] ' + (configStr ? 'saved' : 'cleared') + ' in GX Core for ' +
             rec.fullName + ' (' + rec.employeeId + ')');
  return { ok: true, nameKey: nameKey, employee_id: r.employee_id || rec.employeeId,
           name: r.name, seed: r.seed, cleared: !!r.cleared };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Period Standings — manager-facing, all stores vs current-PP goal.
//  The live, self-serve version of the standings Mike broadcasts a few times per
//  period. NO bonus figures. Cheap by design: completed-day sales come from the
//  EOD_Snapshots sheet (one read), and only TODAY is pulled fresh from Dutchie.
//  Pace/projection is computed client-side from elapsedFrac.
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Which source served the settled portion of the last standings computation, and when.
 * Public-readable via action=libversion — no sales figures, just the connector name, a row count
 * and a timestamp.
 *
 * WRITES ONLY ON CHANGE. Kiosks poll standings continuously; an unconditional
 * PropertiesService.setProperty here would burn the daily write quota and slow every call. In steady
 * state this costs one read and no write.
 */
function recordStandingsSource_(source, rowCount) {
  try {
    var props = getProps_();
    var prev  = props.getProperty('GC_STANDINGS_SOURCE') || '';
    var stamp = source + '@' + new Date().toISOString() + '#' + (rowCount || 0);
    // Compare the source and row count, ignoring the timestamp — otherwise every call is a "change".
    if (prev.split('@')[0] === source && prev.split('#')[1] === String(rowCount || 0)) return;
    props.setProperty('GC_STANDINGS_SOURCE', stamp);
  } catch (e) {}
}
function getStandingsSource_() {
  try { return getProps_().getProperty('GC_STANDINGS_SOURCE') || ''; } catch (e) { return ''; }
}

function getStandings_(hardRefresh) {
  var cache  = CacheService.getScriptCache();
  if (!hardRefresh) {
    var cached = cache.get('gc_standings_v1');
    if (cached) { try { return JSON.parse(cached); } catch (e) {} }
  }

  var props     = getProps_();
  var pp        = currentPPStart_(props);
  var ppStartMs = pp.ppStartMs, PP_MS = pp.PP_MS;   // PP_MS: duration only, see linearFrac below
  var DAY_MS    = 86400000;
  var nowMs     = Date.now();

  var ppStartStr = pp.ppStartStr;
  var ppEndStr   = pp.ppEndStr;
  var todayStr   = Utilities.formatDate(new Date(nowMs),                 STORE_TZ, 'yyyy-MM-dd');
  var daysTotal  = ppDays_();
  // Which day of the period today is — counted in PT CALENDAR days. Dividing elapsed ms by DAY_MS
  // is an hour out for the rest of any period containing a DST change, which flips this to the
  // wrong day for the hour either side of midnight.
  var dayNum     = Math.max(1, Math.min(daysTotal,
                     Math.round((ptDateToUtcMs_(todayStr) - ptDateToUtcMs_(ppStartStr)) / DAY_MS) + 1));

  // Per-store PP sales. SETTLED days (ppStart..yesterday) come from GX Core's shared sales cache
  // (closing-report net = Dutchie EOD to the penny). TODAY is not in the cache until it settles overnight,
  // so pull only today live. Falls back to the whole-settled-range Dutchie pull if the cache is momentarily
  // unavailable, so standings never breaks.
  // (Re-migrated to getSalesDaily 2026-08-13 after core-admin hardened the nightly refresh — retry +
  //  self-heal + alert-on-partial, GX Core @83 — and re-audited 0 stale over 30 days. The ~11% drift in
  //  Aug was stale trailing days, now fixed. The nightly eodGuardCheck_ tripwire watches for any recurrence.)
  var todayStartMs = ptDateToUtcMs_(todayStr);
  var yestStr      = Utilities.formatDate(new Date(todayStartMs - 12 * 3600000), STORE_TZ, 'yyyy-MM-dd');

  var ppSales = Object.create(null);
  STORES.forEach(function(s) { ppSales[s.slug] = 0; });

  // Settled portion — GX Core cache, with a Dutchie fallback.
  if (ppStartStr <= yestStr) {
    var usedCache = false;
    try {
      var id2slug = gxStoreIdToAppSlug_();
      var rows = settledSalesRows_('', ppStartStr, yestStr) || [];   // Sheets or gx-api: see settledSalesRows_
      if (rows.length) {
        rows.forEach(function(r) {
          var slug = id2slug[String(r.store)] || String(r.store);
          // ppSales is Object.create(null) (line above), so it has NO hasOwnProperty — calling it
          // as a method threw TypeError on the first row, the bare catch below swallowed it, and
          // usedCache stayed false. The GX Core cache branch has therefore never once succeeded;
          // every pay-period figure came from the Dutchie fallback. Numbers were right, the cache
          // was dead weight. Same safe idiom as own_() in auth.gs.
          if (Object.prototype.hasOwnProperty.call(ppSales, slug)) ppSales[slug] += Number(r.net || 0);
        });
        usedCache = true;
      }
    } catch (e) {}
    // Record WHICH source actually served this, the way Sales' gxpin reports qb.last_source. Before
    // this, "the cache is working" was unfalsifiable from outside: standings is auth-gated, the
    // fallback produces the same numbers, and the failure was a swallowed TypeError. That is exactly
    // how this branch ran zero times for its entire life without anyone noticing.
    // 'gx-api' when the switch is on AND gx-api's answer was complete; 'gxcore' for the Sheets read
    // (including every gx-api fallback) — so ?action=libversion shows whether the switch is biting.
    recordStandingsSource_(usedCache ? (_settledSalesLastSource_ || 'gxcore') : 'dutchie', usedCache ? rows.length : 0);
    if (!usedCache) {   // cache down → fallback: settled days from Dutchie
      try {
        var settledRange = { fromUTC: new Date(ppStartMs).toISOString(), toUTC: new Date(todayStartMs - 1).toISOString() };
        var settledAgg   = byStoreAggCached_(settledRange, hardRefresh);
        STORES.forEach(function(s) { ppSales[s.slug] += (settledAgg[s.slug] || {}).sales || 0; });
      } catch (e) {}
    }
  }

  // Today (live) — the cache has no today row.
  try {
    var todayRange = { fromUTC: new Date(todayStartMs).toISOString(), toUTC: new Date(Math.min(nowMs, todayStartMs + DAY_MS - 1)).toISOString() };
    var todayAgg   = byStoreAggCached_(todayRange, hardRefresh);
    STORES.forEach(function(s) { ppSales[s.slug] += (todayAgg[s.slug] || {}).sales || 0; });
  } catch (e) {}

  // Day-of-week weighted "expected by now" — a Monday is not a Friday. Uses each
  // store's dowAvg curve (0=Sun..6=Sat) rather than a flat goal/14, so the pace
  // line tracks the real sales shape of the days that have actually elapsed.
  var DOW = [], elapsedFull = [], todayIdx = -1;
  for (var i = 0; i < daysTotal; i++) {
    var noonMs = ppStartMs + i * DAY_MS + 12 * 3600000;   // noon dodges DST edges
    var dStr   = Utilities.formatDate(new Date(noonMs), STORE_TZ, 'yyyy-MM-dd');
    var u      = parseInt(Utilities.formatDate(new Date(noonMs), STORE_TZ, 'u'), 10); // 1=Mon..7=Sun
    DOW.push(u % 7);                    // 7(Sun)->0, 1..6 -> Mon..Sat
    elapsedFull.push(dStr < todayStr);
    if (dStr === todayStr) todayIdx = i;
  }
  var ptn        = ptHourNow_();
  var elapsedHrs = Math.max(0, Math.min((ptn.hour + ptn.minute / 60) - STORE_OPEN_HOUR, STORE_HOURS));
  var intraday   = STORE_HOURS > 0 ? elapsedHrs / STORE_HOURS : 0;
  function expectedParts(dowAvg) {
    if (!dowAvg) return null;
    var total = 0, soFar = 0;
    for (var j = 0; j < daysTotal; j++) {
      var w = Number(dowAvg[DOW[j]]) || 0;
      total += w;
      if (elapsedFull[j])      soFar += w;                 // fully completed day
      else if (j === todayIdx) soFar += w * intraday;      // today, so far
    }
    return { soFar: soFar, total: total };
  }
  var linearFrac = Math.max(0, Math.min(1, (nowMs - ppStartMs) / PP_MS)); // fallback

  var users = lbRosterList_();   // GX Core's roster -- store managers by home store
  var chainTarget = 0, chainSales = 0, chainSoFar = 0, chainTotal = 0;
  var stores = STORES.map(function(store) {
    var sales = ppSales[store.slug] || 0;
    var res = null;
    try { res = resolveGoal_(store.slug); } catch (e) {}
    var target = res ? (res.effectivePP || 0) : 0;
    var parts  = res && res.g ? expectedParts(res.g.dowAvg) : null;
    var ef     = (parts && parts.total > 0) ? parts.soFar / parts.total : linearFrac;
    if (parts) { chainSoFar += parts.soFar; chainTotal += parts.total; }
    var mgr = users.find(function(u) {
      return u.storeSlug === store.slug && u.role === 'store_manager';
    }) || {};
    chainTarget += target; chainSales += sales;
    return {
      slug:         store.slug,
      name:         store.name,
      mgrName:      mgr.displayName || '',
      target:       Math.round(target),
      sales:        Math.round(sales),
      expectedFrac: r3_(ef),
      hourShape:    getHourlyDistCached_(store) || null,
    };
  });
  var chainEf = chainTotal > 0 ? chainSoFar / chainTotal : linearFrac;

  var out = {
    ok: true,
    payPeriod: { start: ppStartStr, end: ppEndStr, dayNum: dayNum, daysTotal: daysTotal },
    chain:     { target: Math.round(chainTarget), sales: Math.round(chainSales), expectedFrac: r3_(chainEf) },
    stores:    stores,
  };
  try { cache.put('gc_standings_v1', JSON.stringify(out), 90); } catch (e) {}
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Incentive thresholds — READ ONLY, for the kiosk discount color.
//  The incentive engine that used to live here (the payload, the per-seller
//  performance slice, the frozen closed periods and their routes) was retired
//  2026-09-14: GX Crew scores pay from GX Core's incentive_perf, and GX Core
//  holds the frozen-period archive. What stays is the discount target below.
// ─────────────────────────────────────────────────────────────────────────────

/** Default (editable) bonus thresholds. Amounts in $, discounts/AOV as shown. */
function incentiveDefaults_() {
  return {
    hoursPerPeriod: 80,
    budtender: {
      txnQualify: 200,               // min transactions to qualify for perf bonuses
      txnQualifyLowVol: 150,         // lower bar for low-volume stores
      lowVolStores: ['center', 'portland'],
      aovTarget: 33, aovBonus: 25,   // +$ if qualified & AOV ≥ target
      discountMaxPct: 1.5, discountBonus: 25, // +$ if qualified & discretionary discount ≤ max% (loyalty/promos already excluded)
      attendanceBonus: 15,           // +$ if 100% attendance
    },
    manager: {
      salesTiers: [ { pct: 110, bonus: 300 }, { pct: 105, bonus: 200 }, { pct: 100, bonus: 100 } ],
      discountTiers: [ { maxPct: 1.5, bonus: 100 }, { maxPct: 2.0, bonus: 50 } ],
      aovTarget: 33, aovBonus: 50,
      teamAttendancePerHead: 25,      // +$ per team member with 100% attendance
    },
    admin: {
      tiers: [ { pct: 110, bonus: 600 }, { pct: 105, bonus: 450 }, { pct: 100, bonus: 300 } ],
      maxPerStore: 50,                // cap = #stores × this
    },
  };
}

/* GX CORE HOLDS THE THRESHOLDS NOW (kv `incentiveThresholds`), because they are not Leaderboard's.
 * GX Crew owns compensation and edits them there; this app still READS them, both for the incentive
 * payload and — the part that is easy to miss — for the kiosk's discount coloring, which takes its
 * target from budtender.discountMaxPct. Two copies of that number means the board grades staff
 * against a goal nobody set on it.
 *
 * Cached for the execution: getKv is a sheet read, and the discount path asks for this per store.
 * The cache is CLEARED AT THE TOP OF doGet, and that is not optional — Apps Script reuses a warm
 * instance across requests, so a module-level global outlives the request that filled it. Without
 * the reset, changing a threshold in GX Core appeared to do nothing for minutes at a time: the
 * write landed, the sheet held the new value, and this app kept serving the old one. Caught by
 * setting aovTarget to 34 and watching it keep reporting 33.
 *
 * Falls back to the local ScriptProperty and then to the built-in defaults. That order matters —
 * if GX Core is unreachable this app must keep scoring exactly as it did rather than silently
 * reverting everyone to defaults, which would repaint the whole board and change the incentive. */
var _incThreshCache_ = null;
function getIncentiveThresholds_() {
  if (_incThreshCache_) return _incThreshCache_;
  var ok = function (t) { return t && t.budtender && t.manager && t.admin; };
  try {
    var fromCore = JSON.parse(GXCore.getKv('incentiveThresholds') || 'null');
    if (ok(fromCore)) { _incThreshCache_ = fromCore; return fromCore; }
  } catch (e) {}
  try {
    var saved = JSON.parse(getProps_().getProperty(GC_INCENTIVE_THRESH_KEY) || 'null');
    if (ok(saved)) { _incThreshCache_ = saved; return saved; }
  } catch(e) {}
  _incThreshCache_ = incentiveDefaults_();
  return _incThreshCache_;
}
