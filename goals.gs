// ============================================================
//  Green Cross — Goals & Targets  (goals.gs)
//  Pay-period goal calculation, YoY comparisons, daily/DOW
//  targets, and the daily trigger that refreshes them.
// ============================================================

/**
 * Returns all store plans.
 * Stored in ScriptProperties as GC_STORE_PLANS_KEY:
 *   { "baseline": { "monthly": 255000, "daily": 8500 }, ... }
 */
function getStorePlans_() {
  const raw = getProps_().getProperty(GC_STORE_PLANS_KEY);
  return JSON.parse(raw || '{}');
}

/** Returns the nickname map { nameKey: displayName }, with keys normalized (no periods). */
/**
 * Nicknames, keyed by nameKey. GX Core only — Crew owns them.
 *
 * The local GC_NICKNAMES_JSON fallback is gone: gxRosterDelta() reported 0 local-only nicknames and
 * 0 disagreements, so it was carrying nobody. This is the fix for a nickname typed in Crew appearing
 * to revert on the board — there is exactly one copy now.
 *
 * preferred_name is the nickname alone ("Nate"); applyNickname_ pairs it with the surname where a
 * full display name is wanted.
 *
 * A LAST INITIAL IS ADDED ONLY WHERE TWO PEOPLE WOULD OTHERWISE READ THE SAME. Two people on the
 * active roster go by Nate (Nathaniel Schneider, Robert Wydick) and two go by Zach (Babcock,
 * Rodriguez); everybody else is unambiguous on a first name and the board stays first names, which
 * is how the shop talks. Sky's call, 2026-09-15, over initials for all 42.
 *
 * WHY IT IS DERIVED HERE RATHER THAN STORED. The disambiguator used to live in preferred_name
 * itself -- "Zach B" -- which is right on a kiosk tile and wrong in every app that also shows a
 * surname ("Zach B Babcock"). GX Core derives short_name for exactly this surface, so the tile takes
 * that and preferred_name goes back to being the plain nickname everywhere. The cost of deriving is
 * that a name can change when somebody ELSE is hired or leaves: a second Amirah turns the first one
 * into "Amirah M". That is the behavior we want -- the board disambiguates when it has to.
 *
 * Falls back to preferredName where short_name is absent -- an older pinned library version does not
 * derive it, and bare first names are the behavior we already had, not a new failure.
 */
function getNicknames_(store) {
  var out = {};
  try {
    var recs = gxAllRecs_();
    var keys = Object.keys(recs);

    /* THE COLLISION IS COUNTED AT ONE STORE, NOT ACROSS THE CHAIN (Sky, 2026-09-17: "we only need
     * to add the last initial if two people have the same name at the same store, so at Baseline we
     * have two Zach's, we need it, at Century we only have one Nate, don't need it").
     *
     * It used to count all 42 live people, so Nate Wydick wore an initial at Century because a
     * different Nate works at Baseline — two people who can never appear on the same screen. A
     * kiosk shows ONE store, and the disambiguator exists for the room on that board, so the room
     * is what it should be measuring.
     *
     * NO STORE MEANS THE CHAIN, deliberately: the director's staff table and the badge strip list
     * every store at once, and there two Nates genuinely do sit together. The caller says which
     * question it is asking rather than one answer trying to serve both.
     */
    var scoped = !!(store && store.slug);

    // How many DISTINCT LIVE people answer to each casual name. Distinct matters: gxAllRecs_ files
    // one person under several name keys (legal name and display name both), so counting keys would
    // make everybody collide with themselves. Live matters: somebody who left should not be putting
    // an initial on the tile of somebody who is still here.
    var seen = {}, casualCount = {};
    keys.forEach(function (k) {
      var rec = recs[k];
      if (!gxIsLive_(rec.status)) return;
      // gxRecBelongsToStore_ translates Crew's home_store id through the registry, and answers TRUE
      // when it cannot judge (no home store, or a cold registry) — so an unknown never silently
      // removes somebody from the count and un-disambiguates a name that needs it.
      if (scoped && !gxRecBelongsToStore_(rec, store)) return;
      var id = rec.employeeId || k;
      if (seen[id]) return;
      seen[id] = true;
      var c = gxCasualNameOf_(rec).toLowerCase();
      if (c) casualCount[c] = (casualCount[c] || 0) + 1;
    });

    keys.forEach(function (k) {
      var rec = recs[k];
      var casual = gxCasualNameOf_(rec);
      var shared = casual && casualCount[casual.toLowerCase()] > 1;
      var n = shared ? (rec.shortName || casual) : rec.preferredName;
      if (n) out[k] = n;
    });
  } catch (e) { gxRosterWarn_(e); }
  return out;
}


/* A SECOND map of casual names used to live here, so the director's staff table could pair the
 * plain nickname with the surname while the kiosk tile kept the disambiguated one. It is gone: the
 * lookup is by DUTCHIE name, so a nickname is only ever found when the Dutchie surname matches the
 * one GX Core holds — which means gxWithSurname_, taking the initial back off beside that surname,
 * already covered every case the map did. Backing the map out left every test green, and a branch
 * no test can fail is a branch nobody can trust. One rule, in gx_roster.gs. */


/**
 * Returns which goal set is active for a store: whichever of rolling vs. YoY
 * produces the higher PP goal. Never lowers the bar.
 * @param {Object} gr  Rolling goals object for the store
 * @param {Object} gy  YoY goals object for the store
 * @returns {'rolling'|'yoy'}
 */
function activeGoalSource_(gr, gy) {
  var rPP = (gr && gr.ppGoal) ? gr.ppGoal : 0;
  var yPP = (gy && gy.ppGoal) ? gy.ppGoal : 0;
  return (yPP > rPP) ? 'yoy' : 'rolling';
}

/**
 * Returns the manual PP goal overrides map: { slug: finalPPGoal (number) }.
 * When a store has an entry here it overrides max(rolling, yoy) entirely.
 * Stretch is NOT applied on top — the stored value IS the goal.
 */
function getManualPPGoals_() {
  var raw = getProps_().getProperty(GC_MANUAL_PP_KEY);
  if (!raw) return {};
  try { return JSON.parse(raw); } catch(e) { return {}; }
}

/**
 * Lazy-compute store-level revenue goals for the current pay period.
 *
 * Fetches the last 12 completed pay periods (= 168 days ≈ 6 months, 24
 * occurrences of each day of week) in parallel via fetchAllStoresTransactionsMulti_.
 * A ~6-month window tracks the store's recent run-rate — responsive enough that
 * an improving store's goal rises with it (rather than lagging a full year and
 * leaving an incentive target too easy to beat). Computes:
 *   ppGoal  — average of 12 PP revenue totals (recent run-rate trend)
 *   dowAvg  — { 0..6: avg daily revenue } where 0=Sun,1=Mon,...,6=Sat (matches ptNow_().dow)
 *   monthly — exact sum of DOW averages × actual weekday count for current month
 *
 * Results are cached in ScriptProperties keyed by PP start date and are valid
 * for the entire 14-day pay period. _goalsCache_ provides request-scope memoization
 * so repeated calls within one HTTP request don't re-read ScriptProperties.
 *
 * @param  {boolean} forceRecompute  True → ignore cache and recompute from Dutchie
 * @return {Object}  { storeSlug: { ppGoal, dowAvg, monthly, ppStart, ppEnd, computedAt } }
 */
// Goal data-source version. Bumping this invalidates the persisted goal caches so the next
// compute re-runs from the current source. v2/v4 = GX Core sales cache; v3 = live Dutchie pulls.
var GOALS_SRC_VER = 4;   // 4 = re-migrated to GX Core sales cache (core-admin hardened the refresh + re-audited
                         //     0 stale/30d, GX Core @83, 2026-08-13). Bumped from 3 to invalidate the Dutchie caches.

// Daily NET per store for a set of pay-period ranges, sourced from the GX Core sales cache in ONE read
// (vs ~12–36 Dutchie /reporting/transactions batches). Returns an array parallel to `ranges`, each entry
// { appSlug: { 'yyyy-mm-dd': net } } — the same shape the old aggregateByDay_(txns) fed, so the goal math
// downstream is unchanged. The cache holds settled days only, which is exactly what goal history needs
// (all these ranges are completed pay periods). Closing-report net = Dutchie EOD to the penny.
function dailyNetForRanges_(ranges) {
  if (!ranges || !ranges.length) return [];
  var minMs = Infinity, maxMs = -Infinity;
  ranges.forEach(function(r) {
    var f = new Date(r.fromUTC).getTime(), t = new Date(r.toUTC).getTime();
    if (f < minMs) minMs = f;
    if (t > maxMs) maxMs = t;
  });
  var spanFrom = Utilities.formatDate(new Date(minMs), STORE_TZ, 'yyyy-MM-dd');
  var spanTo   = Utilities.formatDate(new Date(maxMs), STORE_TZ, 'yyyy-MM-dd');

  // One cache read (all stores); join GX store_id → app slug; build { slug: { day: net } }.
  var id2slug = gxStoreIdToAppSlug_();
  var netBySlug = {};
  STORES.forEach(function(s) { netBySlug[s.slug] = {}; });
  (settledSalesRows_('', spanFrom, spanTo) || []).forEach(function(row) {   // Sheets or gx-api: see settledSalesRows_
    var slug = id2slug[String(row.store)] || String(row.store);
    if (netBySlug[slug]) netBySlug[slug][String(row.date)] = Number(row.net || 0);
  });

  // Bucket days into each range by PT date string (inclusive), preserving per-range structure.
  return ranges.map(function(r) {
    var fromStr = Utilities.formatDate(new Date(r.fromUTC), STORE_TZ, 'yyyy-MM-dd');
    var toStr   = Utilities.formatDate(new Date(r.toUTC),   STORE_TZ, 'yyyy-MM-dd');
    var perStore = {};
    STORES.forEach(function(s) {
      var days = netBySlug[s.slug] || {}, out = {};
      Object.keys(days).forEach(function(day) { if (day >= fromStr && day <= toStr) out[day] = days[day]; });
      perStore[s.slug] = out;
    });
    return perStore;
  });
}

function getOrComputeGoals_(forceRecompute) {
  // Request-scope memo
  if (!forceRecompute && _goalsCache_) return _goalsCache_;

  const props = getProps_();

  // Determine current PP start
  const { ppStartMs, ppStartStr, ppEndStr } = currentPPStart_(props);

  // Check ScriptProperties cache
  if (!forceRecompute) {
    let cached = {};
    try { cached = JSON.parse(props.getProperty(GC_GOALS_CACHE_KEY) || '{}'); } catch(e) {}
    // ...and only if it covers every store on the list. A store added in the Command Center mid-period
    // would otherwise have no goal (drawn as 0) until the next pay period rolled the cache over.
    var coversAll = cached.goals && STORES.every(function (st) { return Object.prototype.hasOwnProperty.call(cached.goals, st.slug); });
    if (cached.ppStart === ppStartStr && cached.ver === GOALS_SRC_VER && cached.goals && coversAll) {
      _goalsCache_ = cached.goals;
      return _goalsCache_;
    }
  }

  Logger.log('[goals] Computing goals for PP ' + ppStartStr + '…');

  // Build 12 prior completed PP date ranges (≈ trailing 6 months)
  const ROLLING_PP = 12;
  const ranges = [];
  for (var i = ROLLING_PP; i >= 1; i--) {
    var fromMs = ppShift_(ppStartMs, -i);
    var toMs   = ppEndMs_(fromMs);
    ranges.push({ fromUTC: new Date(fromMs).toISOString(), toUTC: new Date(toMs).toISOString() });
  }
  // Report range: oldest PP start → newest completed PP end
  var reportFromStr = Utilities.formatDate(new Date(ppShift_(ppStartMs, -ROLLING_PP)), STORE_TZ, 'yyyy-MM-dd');
  var reportToStr   = Utilities.formatDate(new Date(ppStartMs - 1), STORE_TZ, 'yyyy-MM-dd');

  // Daily net for the 12 completed PPs from the GX Core sales cache (one read, was 72 Dutchie batches).
  Logger.log('[goals] Reading ' + ranges.length + ' PP ranges from the GX Core sales cache…');
  var fetched = dailyNetForRanges_(ranges);

  var goals = {};
  STORES.forEach(function(store) {
    // Merge all 12 PP ranges into one daily revenue map and track per-PP totals
    var allByDay = {};
    var ppTotals = [];

    fetched.forEach(function(byStore) {
      var ppDay  = byStore[store.slug] || {};   // { 'yyyy-mm-dd': net } from the cache
      var ppSum  = 0;
      Object.keys(ppDay).forEach(function(day) {
        allByDay[day] = (allByDay[day] || 0) + ppDay[day];
        ppSum += ppDay[day];
      });
      ppTotals.push(ppSum);
    });

    // PP goal: average of the 12 completed PP totals (recent ~6-month run-rate)
    var ppGoal = ppTotals.length > 0
      ? Math.round(ppTotals.reduce(function(a, b) { return a + b; }, 0) / ppTotals.length)
      : 0;

    // DOW averages — use Utilities.formatDate with STORE_TZ for DST-correct weekday
    // Convention: 'u' format gives 1=Mon…7=Sun; % 7 → Mon=1,…,Sat=6,Sun=0 (matches ptNow_().dow)
    var dowBuckets = {0:[],1:[],2:[],3:[],4:[],5:[],6:[]};
    Object.keys(allByDay).forEach(function(day) {
      var d   = new Date(Date.UTC(Number(day.slice(0,4)), Number(day.slice(5,7))-1, Number(day.slice(8,10)), 12));
      var dow = parseInt(Utilities.formatDate(d, STORE_TZ, 'u'), 10) % 7;  // Mon=1…Sun=0
      dowBuckets[dow].push(allByDay[day]);
    });

    var flatDaily = ppGoal > 0 ? Math.round(ppGoal / ppDays_()) : 0;
    var dowAvg = {};
    for (var d = 0; d <= 6; d++) {
      var vals = dowBuckets[d];
      dowAvg[d] = vals.length > 0
        ? Math.round(vals.reduce(function(a, b) { return a + b; }, 0) / vals.length)
        : flatDaily;
    }

    // Monthly = exact weekday count for the current calendar month × DOW averages.
    // Cached at compute time; getMonthlyGoal_() recomputes live so it stays accurate
    // as the month changes without requiring a full Recalculate.
    var pt      = ptNow_();
    var monthly = computeAccurateMonthly_(dowAvg, pt.year, pt.month);

    goals[store.slug] = {
      ppGoal:     ppGoal,
      dowAvg:     dowAvg,
      monthly:    monthly,
      ppStart:    ppStartStr,
      ppEnd:      ppEndStr,
      computedAt: new Date().toISOString(),
    };

    Logger.log('[goals] ' + store.slug
      + ' pp=$' + ppGoal
      + ' mon=$' + dowAvg[1] + ' fri=$' + dowAvg[5] + ' sat=$' + dowAvg[6]
      + ' mo=$' + monthly);
  });

  // Persist to ScriptProperties
  props.setProperty(GC_GOALS_CACHE_KEY, JSON.stringify({
    ppStart:     ppStartStr,
    ver:         GOALS_SRC_VER,
    computedAt:  new Date().toISOString(),
    reportFrom:  reportFromStr,
    reportTo:    reportToStr,
    goals:       goals,
  }));
  _goalsCache_ = goals;
  return goals;
}

/** Force-recompute goals from Dutchie. Called via ?action=recalculategoals or nightly trigger. */
function recalculateGoals_() {
  try {
    var goals = getOrComputeGoals_(true);
    return { ok: true, stores: Object.keys(goals).length };
  } catch(e) {
    Logger.log('recalculateGoals_ error: ' + e.message);
    return { ok: false, error: e.message };
  }
}

/**
 * Diagnostic: per-pay-period revenue series for ONE store over the last `n`
 * completed PPs (oldest → newest). Feeds goal-window modeling (short vs long
 * vs recency-weighted trend). Director-only.
 */
function getPPSeries_(slug, n) {
  var props = getProps_();
  var pp = currentPPStart_(props);
  var ppStartMs = pp.ppStartMs;
  n = n || 26;
  var reqs = [];
  for (var i = n; i >= 1; i--) {
    var fromMs = ppShift_(ppStartMs, -i);
    reqs.push({
      key:      String(n - i),
      storeKey: getDutchieStoreKey_(slug),
      fromUTC:  new Date(fromMs).toISOString(),
      toUTC:    new Date(ppEndMs_(fromMs)).toISOString(),
      _fromMs:  fromMs,
    });
  }
  var byKey  = fetchTxnPagesByKey_(reqs);
  var series = reqs.map(function(r) {
    var txns  = (byKey[r.key] || []).filter(isRetailSale_);   // isVoid too — see dutchie_fetch.gs
    var total = 0;
    txns.forEach(function(t) { total += txNet_(t); });
    return {
      from:  Utilities.formatDate(new Date(r._fromMs), STORE_TZ, 'yyyy-MM-dd'),
      total: Math.round(total),
    };
  });
  return { ok: true, store: slug, ppCount: series.length, series: series };
}

/**
 * Lazy-compute the same-season FLOOR — store-level revenue for the equivalent
 * period one year ago.
 *
 * Fetches a 6-PP window (±3 PPs) centered on the equivalent week from 52 weeks
 * ago (364 days = exactly 52 weeks, preserves day-of-week alignment) and averages
 * it. 36 parallel requests (6 ranges × 6 stores). Cached per PP start date.
 *
 * This is a pure seasonal floor: the raw year-ago average, NO growth projection.
 * Growth is expressed once, explicitly, via the stretch multiplier applied on top
 * (goal = max(rolling trend, this floor) × (1 + stretch)). The active goal picks
 * whichever of the rolling trend vs. this floor is higher — so the floor only
 * binds when last year's same season beat the current run-rate (i.e. seasonal peaks).
 *
 * @param  {boolean} forceRecompute  True → ignore cache and recompute
 * @return {Object}  { storeSlug: { ppGoal, dowAvg, monthly, yoyFrom, yoyTo, computedAt } }
 */
function getOrComputeYoYGoals_(forceRecompute) {
  if (!forceRecompute && _yoyGoalsCache_) return _yoyGoalsCache_;

  var props = getProps_();
  var { ppStartMs, ppStartStr } = currentPPStart_(props);

  // Check cache
  if (!forceRecompute) {
    var cached = {};
    try { cached = JSON.parse(props.getProperty(GC_YOY_GOALS_KEY) || '{}'); } catch(e) {}
    if (cached.ppStart === ppStartStr && cached.ver === GOALS_SRC_VER && cached.goals) {
      _yoyGoalsCache_ = cached.goals;
      return _yoyGoalsCache_;
    }
  }

  // Equivalent base: 52 weeks (364 days) ago — preserves day-of-week alignment. Shifted in
  // CALENDAR days: 364 * 86400000 crosses two DST changes and lands an hour off PT midnight.
  var yoyBaseMs = ptDateToUtcMs_(ptDateShift_(ppStartStr, -364));

  // 6 bi-weekly windows around the anchor (−3 to +2 PPs) — smooths the floor so
  // one anomalous fortnight last year (a storm, a one-off promo) can't skew it.
  var ranges = [];
  for (var i = -3; i <= 2; i++) {
    var f1 = ppShift_(yoyBaseMs, i);
    ranges.push({ fromUTC: new Date(f1).toISOString(), toUTC: new Date(ppEndMs_(f1)).toISOString() });
  }

  var yoyFrom = Utilities.formatDate(new Date(ppShift_(yoyBaseMs, -3)), STORE_TZ, 'yyyy-MM-dd');
  var yoyTo   = Utilities.formatDate(new Date(ppEndMs_(ppShift_(yoyBaseMs, 2))), STORE_TZ, 'yyyy-MM-dd');
  Logger.log('[yoy] Computing same-season floor for PP ' + ppStartStr + ' | window: ' + yoyFrom + ' – ' + yoyTo);

  // Y1 data (1 year ago) is historical within a PP — cache aggregated totals + DOW buckets.
  // 'net4:' prefix = GX Core cache-sourced (re-migrated 2026-08-13); invalidates the old 'dut3:' Y1 cache.
  var y1CacheKey = 'net4:' + ranges.map(function(r) { return r.fromUTC.slice(0,10); }).join(',');
  var y1Cache = null; // { ppTotals: { slug: avg }, dowByDay: { slug: { 'YYYY-MM-DD': sales } } }
  try {
    var y1Cached = JSON.parse(props.getProperty(GC_YOY1_CACHE_KEY) || '{}');
    if (y1Cached.key === y1CacheKey && y1Cached.ppTotals && y1Cached.dowAvg) {
      Logger.log('[yoy] Y1 cache hit — skipping 36 Dutchie requests');
      y1Cache = y1Cached;
    }
  } catch(e1) { /* ignore, will refetch */ }

  var ppTotalsY1ByStore = {};
  var dowAvgByStore     = {}; // { slug: { 0..6: avgSales } } — pre-aggregated, tiny payload

  if (y1Cache) {
    ppTotalsY1ByStore = y1Cache.ppTotals;
    dowAvgByStore     = y1Cache.dowAvg;
  } else {
    Logger.log('[yoy] Y1 cache miss — reading the same-season window from the GX Core sales cache');
    var fetchedY1 = dailyNetForRanges_(ranges);
    STORES.forEach(function(store) {
      var allByDay = {}, ppTotals = [];
      fetchedY1.forEach(function(byStore) {
        var ppDay = byStore[store.slug] || {};   // { 'yyyy-mm-dd': net } from the cache
        var ppSum = 0;
        Object.keys(ppDay).forEach(function(day) { allByDay[day] = (allByDay[day] || 0) + ppDay[day]; ppSum += ppDay[day]; });
        ppTotals.push(ppSum);
      });
      var ppAvg = ppTotals.length > 0 ? ppTotals.reduce(function(a,b){return a+b;},0)/ppTotals.length : 0;
      ppTotalsY1ByStore[store.slug] = ppAvg;
      var dowBuckets = {0:[],1:[],2:[],3:[],4:[],5:[],6:[]};
      Object.keys(allByDay).forEach(function(day) {
        var d   = new Date(Date.UTC(Number(day.slice(0,4)), Number(day.slice(5,7))-1, Number(day.slice(8,10)), 12));
        var dow = parseInt(Utilities.formatDate(d, STORE_TZ, 'u'), 10) % 7;
        dowBuckets[dow].push(allByDay[day]);
      });
      var flatD = ppAvg > 0 ? ppAvg / ppDays_() : 0;
      var dAvg = {};
      for (var d = 0; d <= 6; d++) {
        var vals = dowBuckets[d];
        dAvg[d] = vals.length > 0 ? Math.round(vals.reduce(function(a,b){return a+b;},0)/vals.length) : Math.round(flatD);
      }
      dowAvgByStore[store.slug] = dAvg;
    });
    try {
      props.setProperty(GC_YOY1_CACHE_KEY, JSON.stringify({ key: y1CacheKey, ppTotals: ppTotalsY1ByStore, dowAvg: dowAvgByStore }));
      Logger.log('[yoy] Y1 aggregates cached for key: ' + y1CacheKey);
    } catch(e1) { Logger.log('[yoy] Y1 cache save failed: ' + e1.message); }
  }

  var goals = {};
  var pt    = ptNow_();

  STORES.forEach(function(store) {
    // Same-season FLOOR = the raw year-ago window average. No growth projection —
    // growth is expressed once, explicitly, via the stretch multiplier on top.
    var ppY1     = ppTotalsY1ByStore[store.slug] || 0;
    var dowAvgY1 = dowAvgByStore[store.slug]     || {};

    var ppGoal    = Math.round(ppY1);
    var flatDaily = ppGoal > 0 ? Math.round(ppGoal / ppDays_()) : 0;

    var dowAvg = {};
    for (var d = 0; d <= 6; d++) {
      dowAvg[d] = (dowAvgY1[d] != null) ? Math.round(dowAvgY1[d]) : flatDaily;
    }

    var monthly = computeAccurateMonthly_(dowAvg, pt.year, pt.month);

    goals[store.slug] = {
      ppGoal:     ppGoal,
      dowAvg:     dowAvg,
      monthly:    monthly,
      yoyFrom:    yoyFrom,
      yoyTo:      yoyTo,
      ppStart:    ppStartStr,
      computedAt: new Date().toISOString(),
    };

    Logger.log('[yoy] ' + store.slug + ' same-season floor=$' + ppGoal + ' mon=$' + monthly);
  });

  props.setProperty(GC_YOY_GOALS_KEY, JSON.stringify({
    ppStart:    ppStartStr,
    ver:        GOALS_SRC_VER,
    computedAt: new Date().toISOString(),
    yoyFrom:    yoyFrom,
    yoyTo:      yoyTo,
    goals:      goals,
  }));
  _yoyGoalsCache_ = goals;
  return goals;
}

/** Force-recompute YoY goals. */
function recalculateYoYGoals_() {
  try {
    var goals = getOrComputeYoYGoals_(true);
    return { ok: true, stores: Object.keys(goals).length };
  } catch(e) {
    Logger.log('recalculateYoYGoals_ error: ' + e.message);
    return { ok: false, error: e.message };
  }
}

/** Prefetch + cache Y1 data only (36 requests). Called from frontend before recalculate. */
// The same-season (Y1) window now comes from the GX Core sales cache inside getOrComputeYoYGoals_ —
// one fast read, no 36-request Dutchie prefetch. This just warms that compute (and its Y1 sub-cache).
function prefetchYoY1_() {
  try {
    getOrComputeYoYGoals_(true);
    return { ok: true };
  } catch(e) {
    Logger.log('prefetchYoY1_ error: ' + e.message);
    return { ok: false, error: e.message };
  }
}

/**
 * Returns the stored stretch multiplier (e.g. 0.025 for 2.5%).
 * Clamped to [0, 0.05]. Defaults to 0 if not set.
 */
function getStretchMultiplier_() {
  var raw = getProps_().getProperty(GC_STRETCH_KEY);
  var val = parseFloat(raw || '0');
  return isNaN(val) ? 0 : Math.max(0, Math.min(0.05, val));
}

/**
 * Count occurrences of each day-of-week in a calendar month (PT-aware).
 * Returns { 0..6: count } using the same DOW convention as ptNow_().dow
 * (1=Mon, 2=Tue, …, 6=Sat, 0=Sun).
 *
 * @param {number} year   Full year (e.g. 2026)
 * @param {number} month  0-indexed month (0=Jan, 11=Dec)
 */
function monthDowCounts_(year, month) {
  var daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  var counts = {0:0, 1:0, 2:0, 3:0, 4:0, 5:0, 6:0};
  for (var d = 1; d <= daysInMonth; d++) {
    var dt  = new Date(Date.UTC(year, month, d, 12));   // noon UTC → correct PT date
    var dow = parseInt(Utilities.formatDate(dt, STORE_TZ, 'u'), 10) % 7; // Mon=1…Sun=0
    counts[dow]++;
  }
  return counts;
}

/**
 * Compute the exact monthly revenue goal by summing each day of the month's
 * DOW average. Accounts for the fact that months have different numbers of
 * each weekday (e.g. May 2026 has 5 Mondays but 4 Sundays).
 *
 * @param {Object} dowAvg  { 0..6: avgDailyRevenue }
 * @param {number} year    Full year
 * @param {number} month   0-indexed month
 * @return {number} Rounded monthly revenue goal
 */
function computeAccurateMonthly_(dowAvg, year, month) {
  var counts = monthDowCounts_(year, month);
  var total  = 0;
  for (var d = 0; d <= 6; d++) {
    total += (dowAvg[d] || 0) * (counts[d] || 0);
  }
  return Math.round(total);
}

/**
 * Count day-of-week occurrences from the 1st of the month through `throughDay`
 * (inclusive, clamped to the month length). Mirror of monthDowCounts_ but bounded
 * to the elapsed portion of the month. Returns { 0:Sun … 6:Sat }.
 */
function dowCountsThroughDay_(year, month, throughDay) {
  var counts = { 0:0, 1:0, 2:0, 3:0, 4:0, 5:0, 6:0 };
  var daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  var last = Math.min(throughDay, daysInMonth);
  for (var d = 1; d <= last; d++) {
    var dt  = new Date(Date.UTC(year, month, d, 12));   // noon UTC → correct PT date
    var dow = parseInt(Utilities.formatDate(dt, STORE_TZ, 'u'), 10) % 7;
    counts[dow]++;
  }
  return counts;
}

/**
 * DOW-weighted expected revenue for the COMPLETED days of the current month
 * (the 1st through yesterday), including the active stretch multiplier. This is
 * the "where MTD sales should be by now" bar for the behind-plan alert.
 *
 * Completed days only (excludes today) so an in-progress day never makes a store
 * look spuriously behind mid-shift. On the 1st there are no completed days → 0,
 * so no store can be flagged behind plan on day 1.
 *
 * Falls back to flat linear proration (completed days / days-in-month) when a
 * store has no day-of-week profile yet.
 *
 * @return {number} expected MTD revenue to date, or 0 if it can't be computed.
 */
function getProratedMonthGoalToDate_(slug) {
  var pt          = ptNow_();
  var completed   = pt.day - 1;                 // days fully elapsed this month
  if (completed <= 0) return 0;                 // day 1 → nothing completed yet

  var res = resolveGoal_(slug);
  var g   = res.g;

  if (g && g.dowAvg) {
    var counts = dowCountsThroughDay_(pt.year, pt.month, completed);
    var total  = 0;
    for (var d = 0; d <= 6; d++) total += (g.dowAvg[d] || 0) * (counts[d] || 0);
    return Math.round(total * (1 + (res.stretch || 0)));
  }

  // Fallback: flat linear when no DOW shape exists.
  var monthly = getMonthlyGoal_(slug);
  if (monthly <= 0) return 0;
  var daysInMonth = new Date(Date.UTC(pt.year, pt.month + 1, 0)).getUTCDate();
  return Math.round(monthly * (completed / daysInMonth));
}

/**
 * Resolve the effective goal set for a store:
 *   1. Manual PP override → scales computed DOW ratios to match the override
 *   2. Otherwise → max(rolling, yoy) + stretch
 * Returns { g (goals object with dowAvg), effectivePP, useManual, stretch }
 */
function resolveGoal_(slug) {
  return resolveEffectiveGoal_(
    slug,
    (getOrComputeGoals_()    || {})[slug],
    (getOrComputeYoYGoals_() || {})[slug],
    getStretchMultiplier_(),
    getManualPPGoals_()
  );
}

/**
 * Pure effective-goal resolution: given a store's rolling goal (gr) and YoY floor (gy) objects plus the
 * stretch multiplier and manual overrides, return { g, effectivePP, useManual, stretch }. Extracted from
 * resolveGoal_ so the SAME logic resolves goals for ANY period — the current one (resolveGoal_) and a past
 * one being backfilled into the ledger (backfillPeriodGoal_). No I/O; caller supplies the inputs.
 */
function resolveEffectiveGoal_(slug, gr, gy, stretch, manuals) {
  gr = gr || {}; gy = gy || {};
  var rPP = gr.ppGoal || 0;
  var yPP = gy.ppGoal || 0;
  var g   = (yPP > rPP) ? gy : gr; // use the higher source for DOW shape
  var computedMaxPP = Math.max(rPP, yPP);

  var manualRaw = manuals[slug];
  var manualPP  = manualRaw ? parseFloat(manualRaw) : NaN;
  if (!isNaN(manualPP) && manualPP > 0) {
    // Treat as stretch-derived only if it matches max(R,Y)×stretch within 1%.
    var expectedPP_      = computedMaxPP * (1 + stretch);
    var isStretchDerived = expectedPP_ > 0 &&
      Math.abs(manualPP - expectedPP_) / expectedPP_ < 0.01;
    if (!isStretchDerived) {
      // True manual override — rescale the DOW shape so it SUMS to the override across the period.
      //
      // The basis is the shape's own two-week total, NOT g.ppGoal. No consumer reads the override
      // figure directly: GX Core's period_goals carries dow_targets, and Sales expands those per date
      // and adds them up. So the number that has to come out right is the SUM of the seven targets
      // over fourteen days — and normalizing on ppGoal only lands there when 2 x sum(dowAvg) happens
      // to equal ppGoal.
      //
      // It does not always. ppGoal is the mean of twelve period TOTALS, while dowAvg is a mean per
      // weekday over the days that HAVE data, so a day the window is missing lowers ppGoal without
      // lowering dowAvg and the rescale overshoots. Measured on Portland Rd, the only manual override
      // in the map: its sales history starts 2025-07-29, so the period beginning 2025-12-22 was short
      // 22 of its 168 window days and Sales rendered that $41,500 goal as $47,735 (+15.0%). The next
      // period was short 8 days and rendered $43,564 (+5.0%); from 2026-01-19 the window had cleared
      // the gap and it landed on $41,500. A DST-stretched window does the same thing with the sign
      // flipped — one extra day in the 168 is the steady -0.7% that store has carried since
      // 2026-04-27.
      //
      // Normalizing on the shape makes the identity true by construction rather than hoping the
      // window is clean. ppGoal stays the fallback only for a store with no shape at all, where
      // there is nothing else to divide by.
      var dowSum = 0;
      if (g.dowAvg) for (var k = 0; k <= 6; k++) dowSum += (g.dowAvg[k] || 0);
      var basis = dowSum > 0 ? dowSum * (ppDays_() / 7) : (g.ppGoal || 1);
      var scale = manualPP / basis;
      var scaledAvg = {};
      if (g.dowAvg) {
        for (var d = 0; d <= 6; d++) {
          scaledAvg[d] = (g.dowAvg[d] || 0) * scale;
        }
      }
      var scaledG = { ppGoal: manualPP, dowAvg: scaledAvg };
      return { g: scaledG, effectivePP: manualPP, useManual: true, stretch: 0 };
    }
  }
  return { g: g, effectivePP: g.ppGoal || 0, useManual: false, stretch: stretch };
}

/**
 * Daily revenue goal — higher of rolling vs. YoY per store + stretch.
 * Manual PP override (if set) bypasses computed goals entirely; stretch not applied on top.
 */
function getDailyGoal_(slug) {
  // Option A: today's DISPLAYED daily goal comes from the stored ledger (stable within the day + identical
  // to what Sales reads), falling back to the live compute if there's no ledger row yet.
  return asOfDailyGoal_(slug, ptNow_().dateStr);
}

/** LIVE daily goal for today from resolveGoal_ — the producer input + the fallback when no ledger row
 *  exists. NOT ledger-backed (that would recurse); this is the deterministic terminal computation. */
function getDailyGoalLive_(slug) {
  try {
    var res = resolveGoal_(slug);
    var g   = res.g;
    if (g && g.dowAvg) {
      var dow  = ptNow_().dow;
      var base = g.dowAvg[dow] || Math.round((g.ppGoal || 0) / ppDays_());
      return Math.round(base * (1 + res.stretch));
    }
  } catch(e) { Logger.log('getDailyGoalLive_ error: ' + e.message); }
  var stretch = getStretchMultiplier_();
  var plan = (getStorePlans_())[slug] || {};
  if (plan.daily)   return Math.round(plan.daily   * (1 + stretch));
  if (plan.monthly) return Math.round(plan.monthly / 30.4 * (1 + stretch));
  return 0;
}

/** Monthly revenue goal — exact weekday count. Manual override scales DOW ratios; otherwise max(rolling,yoy) + stretch. */
function getMonthlyGoal_(slug) {
  try {
    var res = resolveGoal_(slug);
    var g   = res.g;
    if (g && g.dowAvg) {
      var pt      = ptNow_();
      var monthly = computeAccurateMonthly_(g.dowAvg, pt.year, pt.month);
      return Math.round(monthly * (1 + res.stretch));
    }
  } catch(e) { Logger.log('getMonthlyGoal_ error: ' + e.message); }
  var stretch = getStretchMultiplier_();
  var plan = (getStorePlans_())[slug] || {};
  if (plan.monthly) return Math.round(plan.monthly * (1 + stretch));
  if (plan.daily)   return Math.round(plan.daily * 30.4 * (1 + stretch));
  return 0;
}

/**
 * Public endpoint payload — computed daily goals (all 7 DOWs, 0=Sun) and monthly goal
 * for every store, keyed by the Sales Dashboard's budget-sheet store names (locationName).
 * Uses the same resolveGoal_() logic as the kiosk / leaderboard.
 */
function getDailyGoals_() {
  var pt       = ptNow_();
  var MONTHS   = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var result   = {};
  // Option A: prefer the STORED ledger goal for the current period so this (the Sales-facing budget
  // endpoint) can never drift from getPeriodGoals / the kiosk daily target. Live compute is the fallback.
  var curStart = Utilities.formatDate(new Date(currentPPStart_(getProps_()).ppStartMs), STORE_TZ, 'yyyy-MM-dd');
  var fz       = getFrozenPeriodGoal_(curStart);
  STORES.forEach(function(s) {
    var dow = [];
    var led = fz && fz.stores && fz.stores[s.slug];
    if (led && led.dowAvg) {
      for (var d = 0; d <= 6; d++) dow.push(Math.round((led.dowAvg[d] || 0) * (1 + (led.stretch || 0))));
    } else {
      var res = resolveGoal_(s.slug), g = res.g, stretch = res.stretch;
      for (var d2 = 0; d2 <= 6; d2++) {
        if (g && g.dowAvg) {
          var base = g.dowAvg[d2] || Math.round((g.ppGoal || 0) / ppDays_());
          dow.push(Math.round(base * (1 + stretch)));
        } else {
          var plan = (getStorePlans_())[s.slug] || {};
          dow.push(plan.daily ? Math.round(plan.daily * (1 + stretch))
                 : plan.monthly ? Math.round(plan.monthly / 30.4 * (1 + stretch)) : 0);
        }
      }
    }
    result[s.locationName] = { monthly: getMonthlyGoal_(s.slug), dow: dow };
  });
  return { month: MONTHS[pt.month], year: pt.year, stores: result };  // pt.month is 0-indexed
}

// ═══════════════════════════════════════════════════════════════════════════════
//  PUBLISH goals to GX Core — we are the PRODUCER, Core is an opaque store
// ═══════════════════════════════════════════════════════════════════════════════
// Sales/Cashflow used to fetch our /exec directly for these numbers. It now reads them from GX Core
// (?action=published_goals&producer=performance), which serves back exactly what we sent.
//
// NOTHING ON THIS PATH RECOMPUTES ANYTHING, and that is the whole point. GX Core v199 tried to
// DERIVE the same numbers and was backed out in v200 because it disagreed with getDailyGoals_()
// three separate ways:
//   1. rounding order — it summed then rounded; we round each day.
//   2. stretch is PER STORE, off the frozen ledger, and 0 for a manual override. Portland Rd is
//      deliberately unstretched: it carries a manual PP override living in THIS script's
//      properties, which Core cannot see at all.
//   3. store keying — we key on locationName ("River"); Core keyed on dutchie_name ("River Rd").
// So the contract is: getDailyGoals_() output goes over the wire VERBATIM. Do not reshape, round,
// rename, re-key or "tidy" it here. Any transform in this file re-opens all three bugs.

/**
 * 'YYYY-MM' scope for a getDailyGoals_() payload, derived from the payload's OWN month/year so the
 * label can never disagree with the thing it labels (getDailyGoals_ returns month as 'Aug', not 8).
 * Returns null on an unrecognizable month — publishing under a guessed scope is worse than not
 * publishing, because a wrong scope is indistinguishable from a right one at the read end.
 */
function scopeForGoalPayload_(payload) {
  var MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  if (!payload || !payload.year) return null;
  var i = MONTHS.indexOf(String(payload.month));
  if (i < 0) return null;
  return payload.year + '-' + ('0' + (i + 1)).slice(-2);
}

/**
 * Publish this app's finished goal payload to GX Core. Throws on a hard failure (no secret, no
 * library method, bad scope) so a hand-run tells you why; use publishGoalsSafe_ from write paths.
 *
 * Fails CLOSED without GX_DEPLOY_SECRET — GXCore.publishGoals rejects an unsigned publish, so an
 * unset property would otherwise show up as a silent no-op that looks exactly like "nothing changed".
 */
function publishGoalsToCore_() {
  var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) throw new Error('GX_DEPLOY_SECRET is not set on this script — publish fails closed');
  if (typeof GXCore === 'undefined' || !GXCore) throw new Error('GXCore not bound');
  if (typeof GXCore.publishGoals !== 'function') {
    throw new Error('pinned GXCore has no publishGoals() — needs v203+; re-pin AND deploy');
  }

  var payload = getDailyGoals_();                 // ← the finished output. Passed on as-is.
  var scope   = scopeForGoalPayload_(payload);
  if (!scope) throw new Error('could not derive scope from payload month/year: ' + JSON.stringify({ month: payload && payload.month, year: payload && payload.year }));

  var res = GXCore.publishGoals(secret, 'performance', scope, payload);
  // A false ok must be VISIBLE. Logged at the same volume as a success, not swallowed into a return
  // value nobody reads.
  if (res && res.ok) {
    Logger.log('[publishGoals] ok scope=' + scope + ' bytes=' + res.bytes + ' published_at=' + res.published_at);
  } else {
    Logger.log('[publishGoals] FAILED scope=' + scope + ' → ' + JSON.stringify(res));
  }
  return { ok: !!(res && res.ok), scope: scope, bytes: res && res.bytes, published_at: res && res.published_at, raw: res };
}

/**
 * Fire-and-forget publish for goal-WRITE paths, so a manual override reaches Sales in seconds
 * instead of waiting for the 3am tick. Never throws: publishing is downstream of the goal write and
 * must never be the reason a goal write fails.
 */
function publishGoalsSafe_(reason) {
  try {
    var r = publishGoalsToCore_();
    Logger.log('[publishGoals] (' + reason + ') ' + (r.ok ? 'published ' + r.scope : 'NOT published'));
    return r;
  } catch (e) {
    Logger.log('[publishGoals] (' + reason + ') error — goal write unaffected: ' + e.message);
    return { ok: false, error: String(e && e.message || e) };
  }
}

/**
 * Daily revenue goal for a specific day-of-week (0=Sun,1=Mon,...,6=Sat).
 * Used to look up yesterday's goal when displaying pre-open stats.
 */
function getDailyGoalForDow_(slug, dow) {
  try {
    var res = resolveGoal_(slug);
    var g   = res.g;
    if (g && g.dowAvg) {
      var base = g.dowAvg[dow] || Math.round((g.ppGoal || 0) / ppDays_());
      return Math.round(base * (1 + res.stretch));
    }
  } catch(e) { Logger.log('getDailyGoalForDow_ error: ' + e.message); }
  return getDailyGoalLive_(slug);
}

/** PP revenue target — manual override if set, otherwise max(rolling, yoy) + stretch. */
function getPayPeriodTarget_(slug) {
  try {
    var res = resolveGoal_(slug);
    return res.effectivePP ? Math.round(res.effectivePP * (1 + res.stretch)) : 0;
  } catch(e) {
    Logger.log('getPayPeriodTarget_ error: ' + e.message);
    return 0;
  }
}

/**
 * Returns the prorated revenue goal for a given period based on rolling daily avg.
 *   'today' → one day's target
 *   'pp'    → 14-day pay-period target
 *   others  → dailyAvg × range.daysElapsed
 */
function getPeriodGoal_(slug, period, range) {
  const pp = getPayPeriodTarget_(slug);
  if (!pp) return 0;
  const daily = pp / ppDays_();
  if (period === 'today') return Math.round(daily);
  if (period === 'pp')    return Math.round(pp);
  const elapsed = (range && range.daysElapsed) || 0;
  return Math.round(daily * elapsed);
}

/**
 * Compute and cache 14-day pay-period targets for all stores.
 * Fetches TARGET_LOOKBACK_MONTHS monthly chunks in parallel
 * (6 months × 6 stores = 36 parallel HTTP requests via fetchAll).
 *
 * Run nightly via installTargetRefreshTrigger(), or on-demand via
 * ?action=refreshtargets (director auth required).
 *
 * Formula: (net_sales over 6 months) / (actual days) × 14
 */
function refreshTargetsAll() {
  refreshStoreRegistry_();   // the store list comes from GX Core -- see dutchie_proxy.gs
  const props = PropertiesService.getScriptProperties();
  // Use PT date so that a run at e.g. 11 pm PT (= midnight UTC) uses the correct PT month.
  const pt = ptNow_();
  const y  = pt.year;
  const m  = pt.month;   // 0-indexed

  // Build monthly ranges: current month + prior (TARGET_LOOKBACK_MONTHS-1) months
  const ranges = [];
  for (let i = TARGET_LOOKBACK_MONTHS - 1; i >= 0; i--) {
    const rYear  = m - i < 0 ? y - 1 : y;
    const rMonth = ((m - i) % 12 + 12) % 12;   // 0-indexed, wraps correctly
    const firstStr = rYear + '-' + String(rMonth + 1).padStart(2, '0') + '-01';
    // last day of the month: day 0 of next month
    const lastDate = new Date(Date.UTC(rYear, rMonth + 1, 0));
    const lastStr  = Utilities.formatDate(lastDate, STORE_TZ, 'yyyy-MM-dd');
    ranges.push({
      fromUTC: new Date(ptDateToUtcMs_(firstStr)).toISOString(),
      toUTC:   new Date(ptDateToUtcMs_(i === 0 ? pt.dateStr : lastStr) + 24 * 60 * 60 * 1000 - 1).toISOString(),
    });
  }

  // One mega-batch: 6 months × 6 stores = 36 parallel HTTP requests
  const fetched = fetchAllStoresTransactionsMulti_(ranges);

  // Sum net sales per store across all months
  const netBySlug = {};
  STORES.forEach(s => { netBySlug[s.slug] = 0; });
  fetched.forEach(byStore => {
    STORES.forEach(s => {
      (byStore[s.slug] || []).forEach(tx => { netBySlug[s.slug] += txNet_(tx); });
    });
  });

  // Lookback: PT first day of oldest month → PT today (actual calendar days)
  const oldestYear  = m - (TARGET_LOOKBACK_MONTHS - 1) < 0 ? y - 1 : y;
  const oldestMonth = ((m - (TARGET_LOOKBACK_MONTHS - 1)) % 12 + 12) % 12;
  const firstDayStr  = oldestYear + '-' + String(oldestMonth + 1).padStart(2, '0') + '-01';
  const lookbackMs   = ptDateToUtcMs_(pt.dateStr) - ptDateToUtcMs_(firstDayStr);
  const lookbackDays = Math.max(1, Math.round(lookbackMs / (24 * 60 * 60 * 1000)));

  const cache  = {};
  const report = {};
  STORES.forEach(s => {
    const ppTarget = Math.round(netBySlug[s.slug] / lookbackDays * ppDays_());
    cache[s.slug]  = { ppTarget, computedAt: new Date().toISOString() };
    report[s.slug] = ppTarget;
    Logger.log('[targets] ' + s.slug + ': net=' + Math.round(netBySlug[s.slug])
      + ' / ' + lookbackDays + 'd × 14 → pp=$' + ppTarget);
  });

  // Write-only today: nothing in the app reads ppTarget back (getPayPeriodTarget_ goes
  // through resolveGoal_). Kept as the nightly run's audit trail -- it is the only record
  // that this ran and what it computed -- and it is safe to REPLACE the whole property
  // because this function is now its sole writer. Per-employee targets used to share this
  // key and were wiped here every night; they moved to GC_EMP_TARGET_CACHE_KEY.
  props.setProperty(GC_TARGET_CACHE_KEY, JSON.stringify(cache));
  try { refreshGoalLedger_(); } catch (e) { Logger.log('[goalLedger] refresh failed: ' + e); }
  // Publish AFTER the refresh (and after the ledger, which getDailyGoals_ prefers), never on its own
  // clock — that ordering is what guarantees the payload Sales reads can't be older than the numbers
  // it was computed from. This is also the cadence: the nightly 3am refreshTargetsAll trigger carries
  // the publish, so there is no second schedule to drift out of step with the first.
  var pub = publishGoalsSafe_('refreshTargetsAll');
  return { ok: true, lookbackDays, targets: report, published: pub };
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Per-period goal ledger (as-of goals) — PRODUCER side
//  Freezes each pay period's effective goal shape so a past period/day is always scored
//  against the goal that was IN EFFECT THEN, not whatever the goal has since drifted to.
//  Fixes the pay-period rollover drift (Sales note_msxk1v0i; Incentive dashboard re-scoring
//  frozen actuals against the current goal). Sky ruling 2026-08-17: a period's goal is kept
//  fresh while the period is OPEN, then LOCKED the moment it closes — manual edits after close
//  never touch a locked period (closed = frozen; edits only affect the open/future period).
//
//  Local Script-Property ledger for now (one immutable entry per periodStart). When core-admin
//  ships GXCore.gxUpsertPeriodGoals / getPeriodGoals (the shared `period_goals` table proposed in
//  note_msxk1v0i), the writer/reader below AUTO-forward to it — feature-detected, no code change.
// ═══════════════════════════════════════════════════════════════════════════════
var GC_GOAL_LEDGER_PREFIX = 'GC_GOAL_LEDGER_';   // + 'yyyy-mm-dd' periodStart → frozen goal shape

// ── Publishing AHEAD of the open period (2026-08-30, Sky-approved) ────────────────────────────────
// Until now the ledger ENDED at the currently-open period: 21 unbroken 14-day periods from
// 2025-11-10 to 2026-08-30 and nothing after. That was fine while Sales read a budget spreadsheet
// for its month view. It no longer is — Sales (v2.541+) treats frozen period goals as authoritative
// for week/month/YTD and its pgTotal() returns NULL rather than a partial sum if ANY date in the
// window has no period. A calendar month spans 2–4 of our pay periods, so with zero lookahead the
// month view could only ever resolve on the days when the open period happened to reach the month
// end. Everything else silently fell back to `frozen_goals` — a snapshot of the RETIRED GX2 budget
// workbook, taken at severance, which will never change again and already disagreed with these
// numbers by +7.2% overall and ~40% for Portland Rd.
//
// HOW FAR AHEAD. Sky approved "one period ahead, so the ledger always covers the whole current
// month." Those two clauses do not agree, and the second is the requirement. Enumerating every day
// of 2026–2027 against the real 14-day grid: covering the current calendar month needs 0 more
// periods on 25% of days, 1 on 46%, 2 on 28% and 3 on 0.7% (e.g. 2026-08-01, when the open period
// is 07-20..08-02 and August still has the 3rd, 17th and 31st to cover). A flat "one ahead" would
// therefore leave Sales on the frozen snapshot for 28% of all days. So the count is DERIVED from
// the month end rather than fixed — with a floor of 1 (Sky's number, and it also guarantees ≥14
// days of forward cover for the week view, whose window can straddle into next month) and a ceiling
// of 3, which is the arithmetic worst case for a 14-day period against a 31-day month.
//
// WHY IT IS SAFE TO PUBLISH A TARGET FOR A PERIOD THAT HAS NOT HAPPENED: these are TARGETS, not
// actuals. A projected period carries the STANDING goal — the same max(rolling, YoY) + stretch, or
// manual override, that the open period carries — and is rewritten by every nightly run until it
// opens, at which point currentPeriodGoalShape_ replaces it with the authoritative computation for
// that period's own rolling window. It is never written locked, so every one of those rewrites is
// permitted; see writeGoalLedger_, which refuses to lock anything that has not closed.
var PP_LOOKAHEAD_MIN = 1;   // Sky's floor: always at least one period ahead
var PP_LOOKAHEAD_MAX = 3;   // ceiling: worst case to cover a 31-day month with 14-day periods

/**
 * How many FUTURE pay periods to publish so the ledger covers every day of `todayStr`'s calendar
 * month, clamped to [PP_LOOKAHEAD_MIN, PP_LOOKAHEAD_MAX].
 *
 * PURE — takes the period start and today's PT date as strings and returns a number, so the
 * lookahead can be pinned by a test without Properties, GX Core or a clock. Dates are compared as
 * TEXT and shifted with ptDateShift_ (whole calendar days), never by ms arithmetic: a period that
 * contains a DST change is 14 calendar days but 335 or 337 hours, and that is exactly the bug that
 * put five backfilled periods in GX Core a day early.
 *
 * @param {string} curStartStr  current period start, 'YYYY-MM-DD'
 * @param {string} todayStr     today in PT, 'YYYY-MM-DD'
 */
function periodsAheadFor_(curStartStr, todayStr) {
  var y = Number(todayStr.slice(0, 4)), m = Number(todayStr.slice(5, 7));
  var lastDay  = new Date(Date.UTC(y, m, 0)).getUTCDate();   // day 0 of next month = last of this
  var monthEnd = todayStr.slice(0, 7) + '-' + ('0' + lastDay).slice(-2);
  var k = PP_LOOKAHEAD_MIN;
  // Coverage with k future periods ends at curStart + PP length*(k+1) - 1.
  while (k < PP_LOOKAHEAD_MAX && ptDateShift_(curStartStr, ppDays_() * (k + 1) - 1) < monthEnd) k++;
  return k;
}

/**
 * A FUTURE period's ledger entry, projected from the current period's shape.
 *
 * The standing goal IS the projection: manual overrides and stretch are standing values, and the
 * rolling/YoY shape cannot be recomputed for a period whose 12-period lookback would have to include
 * the still-open one (a half-finished period would drag the average down and publish an understated
 * target — the exact failure Sales' refusal of partial windows exists to prevent). So this copies
 * the shape and re-keys it to the future window, and the nightly run corrects it right up until the
 * period opens.
 *
 * `stores` is DEEP-COPIED, not aliased: writeGoalLedger_ stamps flags on the entry and each entry is
 * stored under its own key, and two periods sharing one mutable object is how a later edit to one
 * silently rewrites the other.
 *
 * `projected: true` is LOCAL-ONLY. ledgerEntryToRows_ builds the GX Core row from named fields, so
 * the flag never reaches the shared `period_goals` schema — the column contract is unchanged, and
 * `locked: false` is already the signal a consumer needs for "not final".
 */
function projectedPeriodGoalShape_(shape, periodStartStr) {
  return {
    periodStart: periodStartStr,
    periodEnd:   ptDateShift_(periodStartStr, ppDays_() - 1),
    stores:      JSON.parse(JSON.stringify(shape.stores || {})),
    computedAt:  shape.computedAt,
    projected:   true
  };
}

/** Normalize a dowAvg (object or array keyed 0=Sun..6=Sat) to a plain 7-element number array. */
function normDow_(dowAvg) {
  if (!dowAvg) return null;
  var out = [];
  for (var d = 0; d <= 6; d++) out.push(Number(dowAvg[d] || 0));
  return out;
}

/** Effective goal shape for the CURRENT (open) period, per store, from resolveGoal_. */
function currentPeriodGoalShape_(props) {
  var cur = currentPPStart_(props);
  var stores = {};
  STORES.forEach(function (s) {
    var res = null;
    try { res = resolveGoal_(s.slug); } catch (e) {}
    if (!res) return;
    stores[s.slug] = {
      periodTotal: Math.round(res.effectivePP || 0),   // the target consumers show (pre-stretch)
      dowAvg:      normDow_(res.g && res.g.dowAvg),      // day-of-week shape → per-day pace
      source:      res.useManual ? 'manual' : 'auto',
      stretch:     res.stretch || 0
    };
  });
  return {
    periodStart: cur.ppStartStr,
    periodEnd:   cur.ppEndStr,
    stores:      stores,
    computedAt:  new Date().toISOString()
  };
}

/** Flatten a nested ledger entry into GX Core period_goals rows (one per store) — the gxUpsertPeriodGoals
 *  schema (note_msxyco3a): { store, period_start, period_end, period_total, dow_targets[7], source, stretch,
 *  computed_at, locked }. Key = (store, period_start). */
function ledgerEntryToRows_(entry) {
  var rows = [];
  Object.keys(entry.stores || {}).forEach(function (slug) {
    var s = entry.stores[slug];
    rows.push({
      store:        slug,
      period_start: entry.periodStart,
      period_end:   entry.periodEnd,
      period_total: s.periodTotal,
      dow_targets:  normDow_(s.dowAvg) || [],
      source:       s.source,
      stretch:      s.stretch,
      computed_at:  entry.computedAt,
      locked:       !!entry.locked
    });
  });
  return rows;
}

/** Reshape GX Core period_goals rows[] back into the nested local ledger shape consumers use. */
function rowsToLedgerEntry_(rows, periodStart) {
  if (!rows || !rows.length) return null;
  var stores = {}, periodEnd = null, locked = false, computedAt = null;
  rows.forEach(function (r) {
    if (!r.store) return;   // skip a company-wide "" row if present
    stores[r.store] = { periodTotal: r.period_total, dowAvg: r.dow_targets, source: r.source, stretch: r.stretch };
    periodEnd = r.period_end; if (r.locked) locked = true; computedAt = r.computed_at;
  });
  return { periodStart: periodStart, periodEnd: periodEnd, stores: stores, locked: locked, computedAt: computedAt };
}

/**
 * Persist a ledger entry: local Script Property (fast, our source of truth) + mirror to GX Core's shared
 * period_goals so Sales + Crew read the same as-of goals. `locked` marks a closed period immutable — GX Core
 * refuses to overwrite an already-locked row (skippedLocked), enforcing option-(a) on the shared side too.
 */
function writeGoalLedger_(props, entry, locked) {
  // A LOCK IS PERMANENT. GX Core refuses to overwrite a locked row and there is no unlock route, so
  // locking is only ever correct for a period that has already CLOSED. Since this ledger started
  // publishing FUTURE periods, a stray lock would freeze a PROJECTED number onto a period that has
  // not happened — permanently — and Sales would read it as authoritative for a month that had not
  // been worked yet. Every lock in the app passes through this one function, so the refusal lives
  // here rather than at each call site, and it THROWS rather than quietly writing an unlocked row:
  // a caller that asked to freeze a period must not be allowed to believe it succeeded.
  if (locked) {
    var curStart = currentPPStart_(props).ppStartStr;
    if (!(String(entry.periodStart) < curStart)) {
      throw new Error('refusing to LOCK period ' + entry.periodStart + ' — it has not closed (the '
        + 'current period starts ' + curStart + '), and a lock cannot be undone');
    }
  }
  entry.locked = !!locked;
  if (locked && !entry.lockedAt) entry.lockedAt = new Date().toISOString();
  props.setProperty(GC_GOAL_LEDGER_PREFIX + entry.periodStart, JSON.stringify(entry));
  try {
    if (typeof GXCore.gxUpsertPeriodGoals === 'function') GXCore.gxUpsertPeriodGoals(ledgerEntryToRows_(entry));
  } catch (e) { Logger.log('[goalLedger] central upsert skipped: ' + e); }
}

/** Read a period's frozen goal shape: local first (fast), then GX Core's shared table (reshaped). Null if none.
 *  NOTE: getPeriodGoals('', periodStart) returns { ok, rows:[...] } (store ""), NOT a single entry.
 *
 *  THE ARGUMENT IS A PERIOD START, SO THE MATCH MUST BE ON period_start — NOT "the period containing this
 *  date". GXCore.getPeriodGoals is deliberately dual-purpose: it matches `ps === d || (ps <= d && d <= pe)`,
 *  because its other callers ask "what goal applied on this date?". This function asks a different question —
 *  "is THIS period already frozen?" — and the range half of that match answers it wrong whenever a stored row
 *  is mis-keyed: a stale row is returned for a start it does not actually begin at, and rowsToLedgerEntry_
 *  then stamps it with the REQUESTED start, so the caller gets a mislabeled entry that looks legitimate.
 *
 *  That is not hypothetical. It silently defeated the DST remediation on 2026-08-25: goalbackfillbulk asked
 *  for 2026-03-02, the stale 15-day 2026-03-01..2026-03-15 row matched on range, the guard saw locked:true
 *  and SKIPPED — so the run reported all five mis-dated periods as `alreadyLocked` and wrote nothing. A false
 *  success is worse than a failure here: it reads as "already fixed" and closes the ticket.
 *
 *  Every call site passes a period START (periodStartForDate_ converts first), so filtering to an exact
 *  period_start is what all of them already intend. */
function getFrozenPeriodGoal_(periodStart) {
  var props = getProps_();
  try { var raw = props.getProperty(GC_GOAL_LEDGER_PREFIX + periodStart); if (raw) return JSON.parse(raw); } catch (e) {}
  try {
    if (typeof GXCore.getPeriodGoals === 'function') {
      var r = GXCore.getPeriodGoals('', periodStart);
      if (r && r.ok && r.rows && r.rows.length) {
        var exact = r.rows.filter(function (row) { return String(row.period_start).slice(0, 10) === periodStart; });
        if (exact.length) return rowsToLedgerEntry_(exact, periodStart);
      }
    }
  } catch (e) {}
  return null;
}

/** One-time (idempotent) backfill: push every local ledger entry into GX Core's shared period_goals. */
function pushLocalLedgerToCentral_() {
  var all = getProps_().getProperties();
  var pushed = [], failed = [];
  Object.keys(all).forEach(function (k) {
    if (k.indexOf(GC_GOAL_LEDGER_PREFIX) !== 0) return;
    try {
      var entry = JSON.parse(all[k]);
      var res = (typeof GXCore.gxUpsertPeriodGoals === 'function')
        ? GXCore.gxUpsertPeriodGoals(ledgerEntryToRows_(entry))
        : { skipped: 'GXCore.gxUpsertPeriodGoals not bound' };
      pushed.push({ period: entry.periodStart, locked: !!entry.locked, res: res });
    } catch (e) { failed.push({ key: k, err: String(e) }); }
  });
  return { ok: true, pushed: pushed, failed: failed };
}

/**
 * Producer entry point — called from the 3am refreshTargetsAll trigger (and safe to call
 * opportunistically). (1) refresh the CURRENT open period; (2) lock the last couple of now-closed
 * periods so their as-of goal is frozen; (3) publish enough FUTURE periods to cover the current
 * calendar month. A period captured while open is simply locked in place; a period never captured
 * (pre-deploy) is skipped, not fabricated.
 *
 * refreshTargetsAll is the carrier for all three, deliberately: it already runs nightly at 3am PT,
 * it already recomputes the targets these shapes are built from, and it already carries the
 * goal_publications publish immediately afterwards. A second schedule would be a second clock to
 * drift out of step with the first.
 *
 * THE DAY A PERIOD ROLLS, nothing special happens, and that is the design. The newly-current period
 * already exists — written unlocked as a projection on each of the previous nights — so step (1)
 * finds it, sees it is not locked, and overwrites it with currentPeriodGoalShape_: the authoritative
 * computation against that period's own rolling window, with the `projected` flag gone. Step (2)
 * then locks the period that just closed. Publishing ahead is a HEAD START on a number, never a
 * commitment to it.
 */
function refreshGoalLedger_() {
  var props = getProps_();
  var shape = currentPeriodGoalShape_(props);
  var existingCur = getFrozenPeriodGoal_(shape.periodStart);
  if (!existingCur || !existingCur.locked) writeGoalLedger_(props, shape, false);   // keep current fresh

  var cur = currentPPStart_(props);
  var locked = [], notLocked = [];
  for (var k = 1; k <= 2; k++) {
    var startStr = Utilities.formatDate(new Date(ppShift_(cur.ppStartMs, -k)), STORE_TZ, 'yyyy-MM-dd');
    var e = getFrozenPeriodGoal_(startStr);
    if (!e || e.locked) continue;
    // A closed period still carrying `projected` means the nightly run never fired ONCE during the
    // fourteen days it was open, so the only numbers we hold for it are the ones we guessed before
    // it started. Locking that would freeze a projection as though it were the as-of truth. Leave it
    // UNLOCKED and name it in the return: still readable by Sales, still correctable by a backfill,
    // and it will lock the moment a real shape replaces it. (Before lookahead this case could not
    // arise — an un-refreshed period simply had no row at all and was skipped here.)
    if (e.projected) { notLocked.push(startStr); continue; }
    writeGoalLedger_(props, e, true); locked.push(startStr);
  }

  // ── Forward: publish future periods, ALWAYS unlocked ────────────────────────────────────────────
  // Each is rewritten on every run until it opens, which is what makes this correctable rather than
  // write-once. An already-locked future period is impossible via writeGoalLedger_ — but if one is
  // ever found (a hand-written row in the shared tab), it is reported and left alone rather than
  // overwritten, because GX Core would refuse the write anyway and a silent skip reads as a success.
  var aheadN  = periodsAheadFor_(cur.ppStartStr, ptNow_().dateStr);
  var ahead = [], aheadLocked = [];
  for (var f = 1; f <= aheadN; f++) {
    var fStart = ptDateShift_(cur.ppStartStr, ppDays_() * f);
    var fx = getFrozenPeriodGoal_(fStart);
    if (fx && fx.locked) { aheadLocked.push(fStart); continue; }
    writeGoalLedger_(props, projectedPeriodGoalShape_(shape, fStart), false);
    ahead.push(fStart);
  }

  return { ok: true, current: shape.periodStart, lockedNow: locked, leftUnlocked: notLocked,
           ahead: ahead, aheadSkippedLocked: aheadLocked };
}

// ── As-of goal reconstruction (for backfilling periods that closed before the ledger existed) ──────
// Recomputes a past period's goal shape from the sales cache, exactly as the live path would have at
// that time — rolling window ending the day before the period, same-season YoY floor 52 weeks back.
// PURE: no cache writes (unlike getOrCompute*Goals_), so a backfill never disturbs the current period.

/** Aggregate dailyNetForRanges_ output into { slug: { ppGoal(avg of the ranges), dowAvg{0..6} } }. */
function aggregateRangesToGoal_(fetched) {
  var out = {};
  STORES.forEach(function (store) {
    var allByDay = {}, ppTotals = [];
    fetched.forEach(function (byStore) {
      var ppDay = byStore[store.slug] || {}, ppSum = 0;
      Object.keys(ppDay).forEach(function (day) { allByDay[day] = (allByDay[day] || 0) + ppDay[day]; ppSum += ppDay[day]; });
      ppTotals.push(ppSum);
    });
    var ppGoal = ppTotals.length ? Math.round(ppTotals.reduce(function (a, b) { return a + b; }, 0) / ppTotals.length) : 0;
    var dowBuckets = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
    Object.keys(allByDay).forEach(function (day) {
      var d = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), 12));
      dowBuckets[parseInt(Utilities.formatDate(d, STORE_TZ, 'u'), 10) % 7].push(allByDay[day]);
    });
    var flatDaily = ppGoal > 0 ? Math.round(ppGoal / ppDays_()) : 0;
    var dowAvg = {};
    for (var d = 0; d <= 6; d++) {
      var vals = dowBuckets[d];
      dowAvg[d] = vals.length ? Math.round(vals.reduce(function (a, b) { return a + b; }, 0) / vals.length) : flatDaily;
    }
    out[store.slug] = { ppGoal: ppGoal, dowAvg: dowAvg };
  });
  return out;
}

/** Rolling 12-PP goal shape AS OF a period starting ppStartMs (mirrors getOrComputeGoals_, cache-free). */
function rollingGoalShapeAsOf_(ppStartMs) {
  var ranges = [];
  for (var i = 12; i >= 1; i--) {
    var fromMs = ppShift_(ppStartMs, -i);
    ranges.push({ fromUTC: new Date(fromMs).toISOString(), toUTC: new Date(ppEndMs_(fromMs)).toISOString() });
  }
  return aggregateRangesToGoal_(dailyNetForRanges_(ranges));
}

/** Same-season YoY floor shape AS OF a period starting ppStartMs (mirrors getOrComputeYoYGoals_, cache-free). */
function yoyGoalShapeAsOf_(ppStartMs) {
  // 52 weeks back, DOW-aligned — in calendar days, so two DST changes cannot shift it off midnight.
  var yoyBaseMs = ptDateToUtcMs_(ptDateShift_(
    Utilities.formatDate(new Date(ppStartMs), STORE_TZ, 'yyyy-MM-dd'), -364));
  var ranges = [];
  for (var i = -3; i <= 2; i++) {
    var f1 = ppShift_(yoyBaseMs, i);
    ranges.push({ fromUTC: new Date(f1).toISOString(), toUTC: new Date(ppEndMs_(f1)).toISOString() });
  }
  return aggregateRangesToGoal_(dailyNetForRanges_(ranges));
}

/**
 * Backfill one closed period's frozen goal into the ledger, reconstructed as-of. Writes LOCKED (it's a
 * closed period). Skips if already present + locked. Manual overrides + stretch are STANDING values, so
 * the current ones are used (a period that just closed almost certainly had the same override in effect).
 */
function backfillPeriodGoal_(periodStart) {
  var props = getProps_();
  // This route writes LOCKED, and ?action=goalbackfill&pp=… takes the period start from a query
  // string. goalbackfillbulk only ever walks backwards, but a hand-typed pp= does not have to — and
  // now that the ledger runs AHEAD of the open period, a mistyped future date would land on a real
  // projected row and freeze it forever. Refuse anything that has not closed, with a message rather
  // than the throw from writeGoalLedger_, because this one is reached by a human with a URL.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(periodStart))) {
    return { ok: false, error: 'pp must be a YYYY-MM-DD period start', periodStart: periodStart };
  }
  var curStart = currentPPStart_(props).ppStartStr;
  if (!(String(periodStart) < curStart)) {
    return { ok: false, periodStart: periodStart, currentPeriodStart: curStart,
             error: 'refusing to backfill ' + periodStart + ' — a backfill writes LOCKED and that '
                  + 'period has not closed. The open period and everything after it are kept fresh '
                  + 'by refreshGoalLedger_ and must stay editable.' };
  }
  var existing = getFrozenPeriodGoal_(periodStart);
  if (existing && existing.locked) return { ok: true, skipped: 'already locked', periodStart: periodStart };

  var ppStartMs = ptDateToUtcMs_(periodStart);
  var gr = rollingGoalShapeAsOf_(ppStartMs);
  var gy = yoyGoalShapeAsOf_(ppStartMs);
  var stretch = getStretchMultiplier_();
  var manuals = getManualPPGoals_();

  var stores = {};
  STORES.forEach(function (s) {
    var res = resolveEffectiveGoal_(s.slug, gr[s.slug], gy[s.slug], stretch, manuals);
    stores[s.slug] = {
      periodTotal: Math.round(res.effectivePP || 0),
      dowAvg:      normDow_(res.g && res.g.dowAvg),
      source:      res.useManual ? 'manual' : 'auto',
      stretch:     res.stretch || 0
    };
  });
  var entry = {
    periodStart: periodStart,
    periodEnd:   Utilities.formatDate(new Date(ppEndMs_(ppStartMs)), STORE_TZ, 'yyyy-MM-dd'),
    stores:      stores,
    computedAt:  new Date().toISOString(),
    backfilled:  true
  };
  writeGoalLedger_(props, entry, true);
  return { ok: true, periodStart: periodStart, entry: entry };
}

// ── As-of goal READERS (consumers) — resolve a date/period to the goal in effect THEN ──────────────
// The fix for the rollover drift: a closed period reads its frozen ledger goal; only the open period
// resolves live. Falls back to the live goal if a closed period has no ledger entry (pre-backfill),
// so nothing ever breaks — it just isn't as-of for those.

/** Which pay-period START (yyyy-mm-dd, PT) a given PT date falls in. */
function periodStartForDate_(dateStr) {
  var cur  = currentPPStart_(getProps_());
  // Counted in whole PT calendar days, then in whole periods. Dividing a raw ms difference by a
  // nominal PP_MS mis-rounds by an hour across a DST change and can pick the adjacent period.
  var days = Math.round((cur.ppStartMs - ptDateToUtcMs_(dateStr)) / 86400000);
  var k    = Math.ceil(days / ppDays_());
  if (k < 0) k = 0;
  return Utilities.formatDate(new Date(ppShift_(cur.ppStartMs, -k)), STORE_TZ, 'yyyy-MM-dd');
}

/** As-of daily goal for a store on a PT date: uses that period's frozen DOW shape for closed periods. */
function asOfDailyGoal_(slug, dateStr) {
  var d   = new Date(Date.UTC(Number(dateStr.slice(0, 4)), Number(dateStr.slice(5, 7)) - 1, Number(dateStr.slice(8, 10)), 12));
  var dow = parseInt(Utilities.formatDate(d, STORE_TZ, 'u'), 10) % 7;   // Mon=1…Sun=0
  // Option A (2026-08-18): read the STORED goal ledger for the period this date falls in — for BOTH open
  // and closed periods — so Leaderboard shows the exact daily target Sales reads (getPeriodGoals), with no
  // per-request drift from a borderline manual-override reclassification. Same formula the live path uses:
  // round(dowAvg × (1 + stretch)). Live fallback only when no ledger row exists.
  var fz = getFrozenPeriodGoal_(periodStartForDate_(dateStr));
  if (fz && fz.stores && fz.stores[slug] && fz.stores[slug].dowAvg) {
    var s = fz.stores[slug];
    return Math.round((s.dowAvg[dow] || 0) * (1 + (s.stretch || 0)));
  }
  return getDailyGoalForDow_(slug, dow);
}

/**
 * Install a daily 3 AM trigger for target refresh.
 * Run once from Script Editor — do NOT call via HTTP.
 */
function installTargetRefreshTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'refreshTargetsAll')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('refreshTargetsAll')
    .timeBased().atHour(3).everyDays(1).create();
  Logger.log('Daily target refresh trigger installed (3 AM).');
}

// ── Setup helper (run from editor) ────────────────────────────
/**
 * Write store plans.  Call from Script Editor:
 *   setStorePlans_({
 *     baseline:   { monthly: 255000, daily: 8500 },
 *     ...
 *   });
 */
function setStorePlans_(plans) {
  PropertiesService.getScriptProperties().setProperty(GC_STORE_PLANS_KEY, JSON.stringify(plans));
  Logger.log('Plans saved: ' + JSON.stringify(plans));
  return { ok: true };
}

/** Save per-store manual PP goal overrides. Expects params.goals = JSON string of { slug: value }. */
function saveManualGoals_(params) {
  if (!params.goals) return { ok: false, error: 'Missing goals param' };
  var parsed;
  try { parsed = JSON.parse(params.goals); } catch(e) {
    return { ok: false, error: 'Invalid JSON: ' + e.message };
  }
  // Validate and clean: only known store slugs, positive numbers (or null/0 to clear)
  var known = {};
  STORES.forEach(function(s) { known[s.slug] = true; });
  // Start from what is saved, not from nothing. The store list comes from GX Core now, so a store
  // can be briefly absent from it (removed, or a registry hiccup served the fallback list). This
  // save used to REPLACE the whole map with only the stores it knew this instant -- which would
  // have silently erased that store's override. A store not on the list keeps its value untouched.
  var clean = {};
  try {
    var saved = JSON.parse(PropertiesService.getScriptProperties().getProperty(GC_MANUAL_PP_KEY) || '{}');
    Object.keys(saved).forEach(function (slug) { if (!known[slug] && Number(saved[slug]) > 0) clean[slug] = Number(saved[slug]); });
  } catch (e) {}
  Object.keys(parsed).forEach(function(slug) {
    if (!known[slug]) return;
    var v = parseFloat(parsed[slug]);
    if (v > 0) clean[slug] = v;
    // 0 / null / '' → omit (clears the override)
  });
  PropertiesService.getScriptProperties().setProperty(GC_MANUAL_PP_KEY, JSON.stringify(clean));
  Logger.log('[manualGoals] saved: ' + JSON.stringify(clean));
  // A manual override changes what Sales should see NOW, not at 3am. Fire-and-forget.
  var pub = publishGoalsSafe_('saveManualGoals');
  return { ok: true, published: pub };
}

/**
 * Returns monthly revenue goals for all 12 months of the current year, keyed by
 * Dutchie store name (matching the Sales Dashboard's STORES[].name convention).
 * Uses the same max(rolling, yoy) + stretch + manual override logic as the leaderboard.
 * Response: { ok: true, goals: { locationName: { Jan: X, Feb: Y, ... } } }
 */
function getGoalsForDashboard_() {
  var MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var year = ptNow_().year;
  var dashGoals = {};
  STORES.forEach(function(s) {
    try {
      var res = resolveGoal_(s.slug);  // { g, effectivePP, useManual, stretch }
      var g   = res.g;
      if (!g || !g.dowAvg) return;
      var monthly = {};
      MONTH_NAMES.forEach(function(name, i) {
        var base = computeAccurateMonthly_(g.dowAvg, year, i);
        monthly[name] = Math.round(base * (1 + res.stretch));
      });
      dashGoals[s.locationName] = monthly;
    } catch(e) {
      Logger.log('getGoalsForDashboard_ error for ' + s.slug + ': ' + e.message);
    }
  });
  return { ok: true, goals: dashGoals };
}
