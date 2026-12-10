// ============================================================
//  Green Cross — Sales Performance Dashboard
//  Google Apps Script Backend (dutchie_proxy.gs)
//  Main entry point, constants, and shared utilities.
//
//  Deploy as: Execute as: User deploying the web app
//             Access: Anyone (uses our own HMAC session auth)
//
//  Phase 1 (complete): auth endpoints + static fixture data
//  Phase 2 (current):  real Dutchie API data endpoints wired
//
//  Setup checklist (run from Script Editor, not HTTP):
//    1. People and their access live in GX Core (Command Center → app access, users.default_store).
//       This app keeps no password list — the local one (gc_perf_users) was retired 2026-09-15.
//    2. (removed)
//    3. setStorePlans_({ baseline: { monthly: 255000, daily: 8500 }, ... })
//    4. Store Dutchie keys: Script Properties → DUTCHIE_STORE_KEYS_JSON, keyed by GX CORE store_id:
//       {"bend":"key...","center":"key...","commercial":"key...","hillsboro":"key...","portland-rd":"key...","river-rd":"key..."}
//       (Before 2026-08-29 this was keyed by Dutchie store NAME. The example here used a THIRD set
//        of labels again — "Baseline"/"Century"/"River Rd" — matching neither the property nor Core.
//        Keyed by store_id there is exactly one correct spelling, and it is the one Core publishes.)
//    5. Deploy as web app → copy URL → set GC.api.GAS_URL in api.js
//    6. Set GC.api.USE_FIXTURES = false in api.js
// ============================================================

// ── Constants ─────────────────────────────────────────────────
const GC_SESSION_SECRET_KEY = 'GC_PERF_SESSION_SECRET';
// 30 days (was 7). Sky, 2026-11-23: "my computers are private, 30 days is okay" -- signing in to the
// director/history screens weekly was friction with no matching risk. GX Core moves to 30 days
// separately. This one constant sets every token we mint (login, portal handoff, renew) AND the
// expiresAt the browser trusts, so nothing else needs to change. Kiosks are unaffected: they renew
// within 48h of expiry either way, so they still never sign out. Removing someone's access does not
// wait on this clock: role-gated routes re-read GX Core's roster (requireRole_ -> lbRosterUser_,
// 5-minute cache), renewals ask GX Core (renewSession_), and writes re-check the grant when
// cfg.lbWriteGrantCheck is on (gxCheckWriteGrant_). Tested in tests/session_ttl_test.js.
const GC_SESSION_TTL_MS     = 30 * 24 * 60 * 60 * 1000;
const GC_STORE_PLANS_KEY    = 'GC_STORE_PLANS_JSON';
const GC_STREAKS_KEY        = 'GC_STREAKS_JSON';
const GC_EMPLOYEES_KEY      = 'GC_STORE_EMPLOYEES_JSON';
const GC_PAY_PERIOD_ANCHOR  = 'GC_PAY_PERIOD_ANCHOR'; // stored as "YYYY-MM-DD" local date
const PP_ANCHOR_DEFAULT     = '2026-05-11';           // LAST-RESORT anchor; see payPeriodCfg_
const GC_NICKNAMES_KEY       = 'GC_NICKNAMES_JSON';
// Store-level rolling PP targets, written nightly by refreshTargetsAll. It owns this
// property outright: it rebuilds the whole object and setProperty REPLACES, so anything
// else stored here is erased at 3am. Per-employee daily targets used to share it and were
// silently wiped every night -- they now live in GC_EMP_TARGET_CACHE_KEY below.
const GC_TARGET_CACHE_KEY   = 'GC_ROLLING_TARGET_CACHE_JSON';
// Per-employee daily targets, keyed '<slug>:dow:<yyyy-MM-dd>' -> { nameKey: dollars }.
const GC_EMP_TARGET_CACHE_KEY = 'GC_EMP_TARGET_CACHE_JSON';
const GC_GOALS_CACHE_KEY    = 'GC_GOALS_CACHE_JSON';
const GC_STRETCH_KEY        = 'GC_STRETCH_MULTIPLIER';  // stored as decimal, e.g. 0.025 = 2.5%
const GC_YOY_GOALS_KEY      = 'GC_YOY_GOALS_JSON';
const GC_YOY1_CACHE_KEY     = 'GC_YOY1_CACHE_JSON'; // permanent cache for 1-year-ago data (busts each PP)
const GC_YOY2_CACHE_KEY     = 'GC_YOY2_CACHE_JSON'; // permanent cache for 2-year-ago data (busts each PP)
const GC_EXCLUDED_KEY       = 'GC_EXCLUDED_JSON';   // array of excluded employee nameKeys
const GC_ROLES_KEY           = 'GC_ROLES_JSON';          // { nameKey: 'budtender'|'asst_manager'|'store_manager' }
const ROLE_LABELS = { budtender: 'Budtender', asst_manager: 'Asst. Manager', store_manager: 'Store Manager' };
const GC_MANUAL_PP_KEY      = 'GC_MANUAL_PP_GOALS_JSON'; // slug→final PP goal overrides
// Kiosk display: show the SPIFF sell-through row on staff cards. Stored as TEXT 'true'/'false'
// per the suite rule (booleans are text; read with a truthy check, never === true). Default
// OFF -- SPIFF is a vendor program that is not always running, and an empty row on every
// card is worse than no row at all.
const GC_SPIFF_SHOW_KEY     = 'GC_SPIFF_SHOW';
const GC_AVATAR_CONFIGS_KEY  = 'GC_AVATAR_CONFIGS_JSON'; // { nameKey: { ...avatar_config } }
const GC_HOURLY_DIST_KEY     = 'GC_HOURLY_DIST_JSON';   // per-store same-DOW hourly revenue weights, cached per day
const GC_EOM_KEY             = 'gc_eom_current';         // { employeeKey, since } — Employee of the Month
const GC_INCENTIVE_THRESH_KEY = 'GC_INCENTIVE_THRESH_JSON';  // editable bonus thresholds (see incentiveDefaults_)
const PP_DAYS_DEFAULT        = 14;     // pay-period length — LAST-RESORT default; see payPeriodCfg_
const TARGET_LOOKBACK_MONTHS = 6;      // rolling lookback for target calculation
const DUTCHIE_TAKE           = 5000;   // Take param sent to Dutchie; also the truncation-warning threshold
const STORE_TODAY_TTL_S      = 55;     // GAS CacheService TTL for storeToday / storeLB responses
const DUTCHIE_BASE           = 'https://api.pos.dutchie.com';

// IANA timezone — handles PDT/PST DST transitions automatically.
const STORE_TZ = 'America/Los_Angeles';

// Store open/close hours (PT, 24-hour)
const STORE_OPEN_HOUR  = 8;   // 8 am
const STORE_CLOSE_HOUR = 22;  // 10 pm
const STORE_HOURS      = STORE_CLOSE_HOUR - STORE_OPEN_HOUR; // 14

// Discount flag threshold — the "Flagged Staff" KPI counts staff over this on the
// discretionary discount basis. Aligned with the leaderboard "red" color (>3%).
const DISCOUNT_FLAG_THRESHOLD  = 0.03;
const DISCOUNT_WATCH_THRESHOLD = 0.080;   // (unused since the flat-threshold discount tags/panel were retired)

// Discount names to exclude from the staff discount-rate calculation.
// These are applied by the loyalty system — not by the budtender.
// Case-insensitive substring match against tx.discounts[].discountName.
// Source: 2026-05-25-Discounts export — all Type=Loyalty entries.
const EXCLUDED_DISCOUNT_KEYWORDS = [
  'point redemption',  // "$X off - X point redemption" (all point tiers)
  'reward 1',          // "Reward 1 - Green Cross Edible - 100 point redemption"
  'reward 2',          // "Reward 2 - Green Cross Preroll - 100 point redemption"
];

// Canonical store list — slugs must match src/fixtures/ filenames
// and the frontend GC.STORES registry in utils.js.
//
// storeId = the GX Core `store_id` slug. It is BOTH the join key to Core's stores tab AND the key
// into DUTCHIE_STORE_KEYS_JSON. Credentials are keyed by store_id and nothing else.
//
// This field replaced `dutchieName` on 2026-08-29. That field held a Dutchie key LABEL, and this
// project's labels had Bend and Hillsboro TRANSPOSED relative to Core, Inventory and Sales — so the
// table below carried a compensating swap (slug 'century' → dutchieName 'Hillsboro') to cancel it out.
// Two errors multiplying to the right answer is why the mapping kept getting "fixed" and breaking the
// kiosk (PR #8, 2026-08-26). store_id is Core-owned and unambiguous, so the swap cannot recur.
//
// *Since 2026-09-14 this table is no longer the store list.* The list comes from GX Core's store
// registry on every execution (refreshStoreRegistry_, below). These six are what the registry is
// matched AGAINST: a store they know keeps its slug, board position and locationName exactly as
// before, so kiosk URLs, saved goals, ledgers and Sales' goal keys cannot move. They are also the
// last-resort list when neither GX Core nor a remembered copy of its answer is available.
const STORES_KNOWN_ = [
  { slug: 'baseline',   name: 'Baseline',   storeId: 'hillsboro',   locationName: 'Hillsboro'   },
  { slug: 'center',     name: 'Center',     storeId: 'center',      locationName: 'Center'      },
  { slug: 'century',    name: 'Century',    storeId: 'bend',        locationName: 'Bend'        },
  { slug: 'commercial', name: 'Commercial', storeId: 'commercial',  locationName: 'Commercial'  },
  { slug: 'portland',   name: 'Portland',   storeId: 'portland-rd', locationName: 'Portland Rd' },
  { slug: 'river',      name: 'River',      storeId: 'river-rd',    locationName: 'River'       },
];

// The LIVE list. Same shape and the same name every caller already uses (about a hundred of them),
// but its CONTENTS are replaced in place by refreshStoreRegistry_ at the start of each execution.
const STORES = STORES_KNOWN_.map(function (s) { return Object.assign({}, s); });

/* ─── THE STORE LIST, FROM GX CORE (2026-09-14) ───────────────────────────────────────────────────
 * A store added in the Command Center never appeared on this board, because the list above was
 * typed into the code. Now the registry decides, with rules Sky chose:
 *   - the six known stores keep their order, slugs and locationName; only their NAME follows Core
 *   - a NEW store is added after them (in Core's sort_order), with a slug made from its name
 *   - a store REMOVED from the registry leaves the live board; its history stays where it is
 *   - a NEW location flagged is_dc is left off (a location added as a distribution center is a
 *     warehouse until someone says otherwise). A KNOWN store is never dropped for is_dc: River Rd is
 *     flagged is_dc because it is the chain's distribution hub AND a retail store. v1.821 excluded
 *     every is_dc row and took River off the live board for a few minutes on 2026-09-14.
 * A store that is on the list but has no Dutchie connection yet shows "Unavailable" rather than
 * taking the other stores down (markStoreUnavailable_, dutchie_fetch.gs).
 *
 * NEVER EMPTY. An empty list would not look like an outage -- it would look like a chain with no
 * stores, and saveManualGoals_ would have dropped every override against it. Order of preference:
 * GX Core (cached 5 min) -> the last good answer Core gave (Script Property) -> the six above.
 *
 * Reads GXCore.getStores() directly, NOT getGxStores_: that function builds app_slug FROM this list,
 * and gxStoreIdToAppSlug_ calls it, so going through either would loop.
 * ─────────────────────────────────────────────────────────────────────────────────────────────── */
// v2 / _v2: v1.821 wrote a list WITHOUT River (see the is_dc note above) to both of these. New keys,
// so neither that cached answer nor that "last good" copy can ever be read back.
var GC_STORE_REGISTRY_CACHE_ = 'GC_STORE_REGISTRY_v2';
var GC_STORE_REGISTRY_LKG_   = 'GC_STORE_REGISTRY_LKG_v2';
var _storeRegistrySource_    = 'known';

function storeTextTruthy_(v) {
  if (v === true) return true;
  var t = String(v == null ? '' : v).trim().toLowerCase();
  return t === 'true' || t === 'yes' || t === '1' || t === 'y';
}

function storeSlugify_(text) {
  return String(text || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Registry rows -> this app's store list, or null when the rows cannot produce one. Pure. */
function storeListFromRegistry_(rows) {
  var knownIds = Object.create(null);
  STORES_KNOWN_.forEach(function (k) { knownIds[k.storeId] = true; });
  var live = (rows || []).filter(function (r) {
    if (!r || !String(r.store_id || '').trim()) return false;
    // is_dc only keeps a NEW location off the board. See the header: River Rd is a store and the DC.
    return knownIds[String(r.store_id).trim()] || !storeTextTruthy_(r.is_dc);
  });
  if (!live.length) return null;
  var byId = Object.create(null);
  live.forEach(function (r) { byId[String(r.store_id).trim()] = r; });

  var list = [], used = Object.create(null);
  STORES_KNOWN_.forEach(function (k) {
    var r = byId[k.storeId];
    if (!r) return;                                        // removed in the Command Center
    used[k.slug] = true;
    list.push({ slug: k.slug, name: String(r.display_name || '').trim() || k.name,
                storeId: k.storeId, locationName: k.locationName });
  });

  live.filter(function (r) { return !knownIds[String(r.store_id).trim()]; })
    .sort(function (a, b) {
      return ((Number(a.sort_order) || 9999) - (Number(b.sort_order) || 9999))
        || String(a.display_name || '').localeCompare(String(b.display_name || ''));
    })
    .forEach(function (r) {
      var id = String(r.store_id).trim();
      var name = String(r.display_name || '').trim() || id;
      var slug = storeSlugify_(name) || storeSlugify_(id);
      if (!slug) return;
      if (used[slug]) slug = slug + '-' + storeSlugify_(id);
      if (used[slug]) return;                              // cannot be placed without guessing
      used[slug] = true;
      list.push({ slug: slug, name: name, storeId: id,
                  locationName: String(r.dutchie_name || '').trim() || name, added: true });
    });
  return list.length ? list : null;
}

/** Replace STORES' contents from the registry. Call at the start of every execution. */
function refreshStoreRegistry_() {
  var list = null, source = 'known';
  var cache = null, props = null;
  try { cache = CacheService.getScriptCache(); } catch (e) {}
  try { props = PropertiesService.getScriptProperties(); } catch (e) {}

  try {
    var hit = cache && cache.get(GC_STORE_REGISTRY_CACHE_);
    if (hit) { list = JSON.parse(hit); source = 'core'; }
  } catch (e) { list = null; }

  if (!list) {
    try {
      list = storeListFromRegistry_(GXCore.getStores());
      if (list) {
        source = 'core';
        var json = JSON.stringify(list);
        try { cache && cache.put(GC_STORE_REGISTRY_CACHE_, json, 300); } catch (e) {}
        try { if (props && props.getProperty(GC_STORE_REGISTRY_LKG_) !== json) props.setProperty(GC_STORE_REGISTRY_LKG_, json); } catch (e) {}
      }
    } catch (e) {
      Logger.log('[stores] GX Core registry unreadable, using the last good list: ' + ((e && e.message) || e));
    }
  }
  if (!list) {
    try {
      var lkg = props && props.getProperty(GC_STORE_REGISTRY_LKG_);
      if (lkg) { list = JSON.parse(lkg); source = 'last-good'; }
    } catch (e) { list = null; }
  }
  if (!Array.isArray(list) || !list.length) {
    list = STORES_KNOWN_.map(function (s) { return Object.assign({}, s); });
    source = 'known';
  }

  STORES.length = 0;
  list.forEach(function (s) { STORES.push(s); });
  _storeRegistrySource_ = source;
  return { source: source, slugs: STORES.map(function (s) { return s.slug; }) };
}

// Chunk size for CacheService (leave headroom below 100KB limit)
const CHUNK_SIZE = 90000; // bytes per chunk

// Request-scoped memoization — reset to null at start of each GAS execution.
var _goalsCache_    = null;
var _yoyGoalsCache_ = null;
var _ppStartCache_  = null;   // currentPPStart_() result for this execution
var _ppCfgCache_    = null;   // payPeriodCfg_() result for this execution
var _propsCache_    = null;   // getProps_() — ScriptProperties singleton per execution

// ── Pay-period helpers ───────────────────────────────────────────────────────

/**
 * Returns the ScriptProperties object, reading it only once per GAS execution.
 * Use this instead of PropertiesService.getScriptProperties() in hot paths.
 */
function getProps_() {
  if (!_propsCache_) _propsCache_ = PropertiesService.getScriptProperties();
  return _propsCache_;
}

/**
 * The pay-period calendar — anchor date and length — resolved ONCE per execution.
 *
 * GX Core's `kv` is the registry: cfg.payPeriodAnchor and cfg.payPeriodDays. Crew and SPIFF
 * already read it. Leaderboard did not — it read its own Script Property, falling back to a
 * string literal that happened to match. Four apps agreeing by coincidence, not construction.
 *
 * WHY THIS APP IS THE DANGEROUS ONE. Leaderboard is not a consumer of pay periods, it is the
 * PUBLISHER: it writes period_goals and publishes goal_publications, which Sales and Crew
 * inherit. So the app whose boundaries everyone else adopts was deriving them from a value
 * nobody else could see or edit. The day the anchor moves in the Command Center, Crew and SPIFF
 * follow it and this app does not — and it then publishes goals for a fortnight payroll is not
 * running. Silently: every app reads its configured source correctly, and a date that is merely
 * WRONG still parses. (Filed by core-admin 2026-09-04; Sky's decision the same day.)
 *
 * BOTH VALUES, not just the anchor. The two used to move by different mechanisms — the anchor is
 * a Script Property (global, live, no deploy) while the length was a code constant needing a push
 * and a redeploy. So a cadence change could HALF-APPLY: anchor moves instantly, length lags, and
 * in between the calendar matches neither the old nor the new one, with nothing erroring.
 *
 * FALLBACK ORDER: GX Core → this project's Script Property → the literal default, the same shape
 * the stores registry has to its local table. A kiosk that cannot reach GX Core must still show a
 * board, so a failure here is logged and survived, never thrown.
 *
 * The LIBRARY call, not HTTP: GXCore.getKv runs in-process. ?action=config over UrlFetchApp would
 * add the /exec two-hop and its ~6% flake to a kiosk hot path that does not need it.
 *
 * NOTHING ABOUT THE CALENDAR CHANGES HERE. The anchor is 2026-05-11 and the length 14 in both
 * places today; this reads a value it used to duplicate. No boundary moves, no frozen snapshot is
 * orphaned, no closed payroll history is re-keyed.
 *
 * `props` mirrors currentPPStart_'s optional pre-fetched ScriptProperties, and is the seam the
 * tests inject a different anchor through. That seam is deliberate: core-admin's note retracted
 * its own earlier advice to verify this by editing the LIVE cfg.payPeriodAnchor, because Crew and
 * SPIFF read that key and Crew matches vendor SPIFF money to a pay period by start date — moving
 * the boundary even briefly drops those matches and the vendor column reads $0, indistinguishable
 * from a fortnight nobody earned in. Prove the read with an injected value; never move the key.
 *
 * @param  {GoogleAppsScript.Properties.Properties=} props  Optional pre-fetched ScriptProperties.
 * @return {{ anchor: string, days: number, source: string }}
 */
function payPeriodCfg_(props) {
  if (_ppCfgCache_) return _ppCfgCache_;
  var anchor = null, days = null, source = 'gxcore';

  try {
    if (typeof GXCore !== 'undefined' && typeof GXCore.getKv === 'function') {
      var a = GXCore.getKv('cfg.payPeriodAnchor');
      var d = GXCore.getKv('cfg.payPeriodDays');
      if (a && /^\d{4}-\d{2}-\d{2}$/.test(String(a).trim())) anchor = String(a).trim();
      if (d && isFinite(+d) && +d > 0) days = Math.round(+d);
    }
  } catch (e) {
    Logger.log('payPeriodCfg_: GX Core unreachable (' + e.message + ') — falling back');
  }

  // Per-value fallback, so a registry that carries one and not the other still wins where it can.
  if (!anchor) {
    var local = (props || getProps_()).getProperty(GC_PAY_PERIOD_ANCHOR);
    anchor = (local && /^\d{4}-\d{2}-\d{2}$/.test(String(local).trim()))
      ? String(local).trim() : PP_ANCHOR_DEFAULT;
    source = local ? 'script-property' : 'default';
    Logger.log('payPeriodCfg_: anchor from ' + source + ' (' + anchor + ') — GX Core did not supply one');
  }
  if (!days) {
    days = PP_DAYS_DEFAULT;
    if (source === 'gxcore') source = 'gxcore+default-days';
    Logger.log('payPeriodCfg_: days fell back to ' + days + ' — GX Core did not supply one');
  }

  _ppCfgCache_ = { anchor: anchor, days: days, source: source };
  return _ppCfgCache_;
}

/** Pay-period length in days, from the registry. Use this, never a literal 14. */
function ppDays_() { return payPeriodCfg_().days; }

/**
 * Returns the CURRENT pay period's boundaries. Reads the calendar once per GAS execution and
 * caches the result in _ppStartCache_.
 *
 * Prefer ppStartStr/ppEndStr/ppEndMs over doing arithmetic on ppStartMs — see ppShift_ for why
 * `ppStartMs ± n * PP_MS` is a trap.
 *
 * @param  {GoogleAppsScript.Properties.Properties=} props  Optional pre-fetched ScriptProperties.
 * @return {{ ppStartMs: number, ppEndMs: number, ppStartStr: string, ppEndStr: string, PP_MS: number }}
 */
function currentPPStart_(props) {
  if (_ppStartCache_) return _ppStartCache_;
  var cfg       = payPeriodCfg_(props);
  var anchorStr = cfg.anchor;
  var PP_DAYS   = cfg.days;
  var anchorMs  = ptDateToUtcMs_(anchorStr);
  var PP_MS     = PP_DAYS * 24 * 60 * 60 * 1000;
  var todayMs   = ptDateToUtcMs_(ptNow_().dateStr);
  // Math.round absorbs the ±1h a DST change puts into this difference, so the OFFSET is safe.
  var daysSince = Math.round((todayMs - anchorMs) / (24 * 60 * 60 * 1000));
  var ppOffset  = daysSince >= 0
    ? Math.floor(daysSince / PP_DAYS)
    : Math.ceil(daysSince / PP_DAYS) - 1;
  // Applying that offset is what used to be unsafe. This was `anchorMs + ppOffset * PP_MS`, which
  // lands an hour off PT midnight whenever the anchor and the target period sit on opposite sides
  // of a DST change — and an hour before midnight formats to the PREVIOUS DAY. With the 2026-05-11
  // (PDT) anchor that silently mis-dated every period before 2026-03-08, and would have moved the
  // LIVE period a day early from 2026-11-09. Shift calendar days instead; see ppShift_.
  var ppStartStr = ptDateShift_(anchorStr, ppOffset * PP_DAYS);
  var ppStartMs  = ptDateToUtcMs_(ppStartStr);
  _ppStartCache_ = {
    ppStartMs:  ppStartMs,
    // Derived from the NEXT period's start, so a DST-crossing period is still exactly 14 days.
    ppEndMs:    ptDateToUtcMs_(ptDateShift_(ppStartStr, PP_DAYS)) - 1,
    ppStartStr: ppStartStr,
    ppEndStr:   ptDateShift_(ppStartStr, PP_DAYS - 1),
    // Nominal length. Fine as a DURATION (elapsed fractions, flat daily splits); never use it to
    // derive a boundary date — that is ppShift_/ppEndMs_'s job.
    PP_MS:      PP_MS,
  };
  return _ppStartCache_;
}

// ── PT timezone helpers ──────────────────────────────────────────────────────

/**
 * Get current date/time parts in PT (DST-aware via Utilities.formatDate).
 * Returns { year, month (0-indexed), day, hour, minute, dow (0=Sun), dateStr }
 */
function ptNow_() {
  const now = new Date();
  const str = Utilities.formatDate(now, STORE_TZ, 'yyyy-MM-dd HH:mm:ss');
  // u = ISO weekday: 1=Mon … 7=Sun.  % 7 makes Sun=0, Mon=1 … Sat=6.
  const dow = parseInt(Utilities.formatDate(now, STORE_TZ, 'u'), 10) % 7;
  return {
    year:    parseInt(str.slice(0, 4), 10),
    month:   parseInt(str.slice(5, 7), 10) - 1,   // 0-indexed
    day:     parseInt(str.slice(8, 10), 10),
    hour:    parseInt(str.slice(11, 13), 10),
    minute:  parseInt(str.slice(14, 16), 10),
    dow,
    dateStr: str.slice(0, 10),   // 'YYYY-MM-DD'
  };
}

/**
 * Convert a PT date string ('YYYY-MM-DD') to UTC milliseconds for midnight PT
 * on that date. Correct for both PDT (UTC-7) and PST (UTC-8).
 */
function ptDateToUtcMs_(ptDateStr) {
  const [y, mo, d] = ptDateStr.split('-').map(Number);
  // Probe at noon UTC — avoids any ambiguity around midnight or DST transitions.
  const noon  = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0));
  const ptH   = parseInt(Utilities.formatDate(noon, STORE_TZ, 'H'), 10);
  const offMs = (12 - ptH) * 3600000;   // PDT → 7h, PST → 8h
  // PT midnight = Date.UTC(y,mo-1,d,0,0,0) + offset
  return Date.UTC(y, mo - 1, d) + offMs;
}

/**
 * UTC ms for a PT WALL-CLOCK time on a PT date — 'YYYY-MM-DD' plus hour/minute.
 *
 * NOT `ptDateToUtcMs_(dateStr) + hours * 3600000`. That is the DST trap one level down from the one
 * ptDateShift_ exists for, and it bit the time-of-day comparison window on its first attempt: the
 * fall-back day (Nov 1) is 25 hours long, so adding 11 hours of ms to its midnight lands at 10:00
 * PT, not 11:00. An hour of trade is not a rounding error on a day the board compares you against.
 *
 * IT ROUND-TRIPS RATHER THAN CORRECTING BY AN OFFSET. PT is either UTC-7 or UTC-8, so both
 * candidates are built and the one that FORMATS BACK to the date and hour asked for wins. An
 * earlier version here guessed the day's midnight offset and then nudged by (wanted - got) hours;
 * that cannot cross a day boundary, and for 00:00 on a spring-forward date it answered with the
 * PREVIOUS DAY. Verified across four transition dates at hours 0-23 before and after.
 *
 * The two edges, both deliberate:
 *   · The ambiguous fall-back hour (01:30 happens twice on the November date) resolves to the
 *     FIRST occurrence, which is what "01:30 that morning" means to anyone reading a board.
 *   · The spring-forward gap (02:30 never happens) has no matching instant, so it resolves to the
 *     first real instant after the gap rather than throwing. A window edge has to land somewhere,
 *     and landing an hour late on a day that lost an hour loses no trade.
 */
function ptDateTimeToUtcMs_(ptDateStr, hour, minute) {
  const [y, mo, d] = ptDateStr.split('-').map(Number);
  const h  = Math.max(0, Math.min(23, Number(hour) || 0));
  const mi = Math.max(0, Math.min(59, Number(minute) || 0));
  const base = Date.UTC(y, mo - 1, d, h, mi);
  const wantStr = ptDateStr + ' ' + (h < 10 ? '0' + h : String(h));
  const pdt = base + 7 * 3600000;   // UTC-7
  const pst = base + 8 * 3600000;   // UTC-8
  if (Utilities.formatDate(new Date(pdt), STORE_TZ, 'yyyy-MM-dd HH') === wantStr) return pdt;
  if (Utilities.formatDate(new Date(pst), STORE_TZ, 'yyyy-MM-dd HH') === wantStr) return pst;
  return Math.max(pdt, pst);
}

/**
 * Shift a PT calendar date by whole days. 'YYYY-MM-DD' in, 'YYYY-MM-DD' out.
 *
 * Date.UTC arithmetic on the y/m/d parts never touches a wall clock, so it cannot drift across a
 * DST change the way `ms + n * 86400000` does. Pay periods are defined in CALENDAR days — "the
 * period starts on the 17th" — so calendar arithmetic is the honest model for them.
 */
function ptDateShift_(ptDateStr, days) {
  const [y, mo, d] = ptDateStr.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * UTC-ms of the PT midnight starting the pay period `n` periods away from the one at ppStartMs.
 * n is negative to walk backwards.
 *
 * ALWAYS use this instead of `ppStartMs ± n * PP_MS`. PP_MS is a NOMINAL 14 days; a period that
 * contains a DST change is 14 calendar days but 335 or 337 hours, so fixed-ms arithmetic lands an
 * hour off true midnight and formats back to the WRONG DATE — one day early going back from a PDT
 * anchor into PST. That is not hypothetical: it put five backfilled periods in GX Core period_goals
 * a day early, and made 2026-03-01..2026-03-15 a fifteen-day period carrying a 14-day goal total.
 */
function ppShift_(ppStartMs, n) {
  const startStr = Utilities.formatDate(new Date(ppStartMs), STORE_TZ, 'yyyy-MM-dd');
  return ptDateToUtcMs_(ptDateShift_(startStr, n * ppDays_()));
}

/** Last millisecond of the pay period starting at ppStartMs (i.e. next period's start, minus 1). */
function ppEndMs_(ppStartMs) {
  return ppShift_(ppStartMs, 1) - 1;
}

/**
 * Get PT hour + minute right now (DST-aware).
 * Returns { hour, minute }
 */
function ptHourNow_() {
  const str = Utilities.formatDate(new Date(), STORE_TZ, 'HH:mm');
  return { hour: parseInt(str.slice(0, 2), 10), minute: parseInt(str.slice(3, 5), 10) };
}

// ── Router ────────────────────────────────────────────────────
function doGet(e) {
  const params = e.parameter || {};
  /* Apps Script reuses a warm instance between requests, so any module-level memo outlives the
     request that filled it. Thresholds now live in GX Core and Sky edits them there; a stale copy
     here means an edit silently does nothing until the instance recycles. Cleared per request. */
  _incThreshCache_ = null;
  /* Same reason, same fix: the discretionary-discount OVERRIDES moved to GX Core kv `discountRules`
     (2026-08-30) and GX Crew edits them there. They are memoized per execution because
     isExcludedDiscount_ runs per discount line per transaction — so the memo has to be dropped here
     or a warm kiosk instance keeps scoring against rules Crew already changed. */
  resetDiscountMemos_();
  // The store list comes from GX Core now; refresh it before anything reads STORES.
  refreshStoreRegistry_();

  // Serve the frontend when no action
  if (!params.action) {
    return HtmlService.createHtmlOutputFromFile('index')
      .setTitle('Green Cross — Performance')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }

  try {
    // ── Public: auth ──────────────────────────────────────
    if (params.action === 'login') {
      return jsonOut(loginUser(params), params.callback);
    }
    if (params.action === 'ping') {
      return jsonOut({ ok: true, ts: new Date().toISOString() }, params.callback);
    }
    // Public: board-eligibility health — counts only, no names. Reports the GXCore version we are
    // ACTUALLY running and whether home_store is arriving, because the eligibility gates fail open
    // and so break by quietly doing nothing. See gxRosterHealth_.
    if (params.action === 'rosterhealth') {
      return jsonOut(gxRosterHealth_(), params.callback);
    }
    // Public: which GXCore version this DEPLOYMENT is actually bound to. appsscript.json records the
    // PUSHED pin, and a pushed pin is not a deployed one -- those can disagree silently. Suite
    // standard, from inventory. An old pin has no libVersion(), which is itself the answer, so the
    // error is REPORTED rather than thrown: a diagnostic that 500s fails exactly when it is needed.
    if (params.action === 'libversion') {
      return jsonOut(getLibVersion_(), params.callback);
    }
    /* Public: can this deployment actually SEND the bug notices below, and is anyone configured to
       receive Core's? Counts and a boolean — never the address itself, which is a real person's.
       WHY IT IS WORTH A ROUTE. handleBugReport_'s notices exist because a filed bug can go
       unannounced, and the one failure they cannot escape is an exhausted mail quota: a library call
       runs in the CALLING project, so GXCore.gxIngestBug's MailApp send is billed here, and a quota
       that refused Core's send refuses the fallback identically. That state is indistinguishable
       from everything working — no error, no email, nothing recorded. This is the only way to ask.
       Taken from SPIFF, 2026-09-09, which added the same to its diag. Reading a real number is also
       how you learn the send path is available at all, rather than assuming a declared scope is a
       granted one.
       THE NUMBER IS THE ACCOUNT'S, NOT THIS APP'S — corrected 2026-09-09, and it changes what the
       reading MEANS. Apps Script meters MailApp per USER ACCOUNT per day, and every GX engine
       deploys as the same owner, so this is ONE allowance shared by all seven apps. Crew's Monday
       digest can exhaust Leaderboard's bug notice. Read it as a suite-wide gauge; a low number is
       not evidence that anything here sent, and SPIFF measured the converse directly — it watched
       the figure fall 1447 → 1417 having sent nothing at all. Do not treat a drop as proof of
       delivery, which is the reading the old wording invited.
       WRAPPED, because a diagnostic that 500s fails exactly when it is needed. */
    if (params.action === 'bugmailhealth') {
      var q = null, qErr = '';
      try { q = MailApp.getRemainingDailyQuota(); } catch (e) { qErr = String((e && e.message) || e); }
      /* THREE STATES, NOT TWO, and the third must never be reported as the second. A key that could
         not be READ is not a key that is unset, and reporting it as "off" would say mail_skipped is
         reachable when nothing is known either way. Crew's point (2026-09-09), and the same shape as
         its own lb_agrees null-coerced-to-false bug and Core's three-state stores_failed rule: the
         natural one-liner — `watch.toLowerCase() === 'off'` over a caught-and-blanked read — gets it
         silently wrong. So the error is carried, and watch_off stays false while it is set. */
      var watch = null, watchErr = '';
      try { watch = GXCore.getKv('cfg.bugWatchEmail'); }
      catch (e) { watchErr = String((e && e.message) || e); }
      /* UNSET IS NOT OFF, and the difference decides whether mail_skipped can ever happen.
         gxBugWatchEmail_ returns a hardcoded default when the key is empty and '' only for the
         literal string 'off', so with the key unset there is ALWAYS a recipient and Core's
         mail_skipped branch is unreachable. Established by the SPIFF session 2026-09-09 and
         re-checked here the same day: ?action=config&key=cfg.bugWatchEmail returns value:null.
         Which is exactly why handleBugReport_ still handles mail_skipped — one config edit makes it
         reachable overnight, from a change nobody would connect to bug mail. A branch deleted as
         dead is the one nobody re-adds. */
      var set = String(watch == null ? '' : watch).trim();
      return jsonOut({
        ok: !qErr && !watchErr,
        // Shared by all seven apps — see the note above. A drop is not evidence THIS app sent.
        remaining_daily_quota: q, quota_error: qErr || undefined,
        /* "CANNOT SEND" AND "COULD NOT TELL" ARE DIFFERENT ANSWERS, and this field exists to keep
           them apart rather than leave every reader to re-derive it. Derived from whether the quota
           READ succeeded (q !== null), never from the number — q === 0 is a real, knowable "no", and
           a thrown read is null with quota_error set. Crew's shape and Crew's field name, taken so
           the suite converges on one; the weaker version infers capability from the read not
           throwing and quietly reports "could not tell" as "can". Same three-state discipline as
           watch_off above. */
        can_send_mail: q === null ? null : q > 0,
        watch_configured: watchErr ? null : !!set,
        watch_error: watchErr || undefined,
        // The one that answers "can mail_skipped happen at all today". Off empties the watch
        // address, and only then can Core end up with nobody to mail. Stays false — never true —
        // when the key could not be read, because unknown must not read as off.
        watch_off: !watchErr && set.toLowerCase() === 'off',
      }, params.callback);
    }
    // Public: WHERE this deployment's pay-period calendar actually came from. The whole failure
    // this fixes is invisible — reading the wrong source still produces a date that parses — so
    // "we now read GX Core" is a claim that has to be checkable against the RUNNING app, not the
    // repo. `source` is the answer: gxcore means the registry answered; script-property or
    // default means the library call did not, and the deployment is still on a private value.
    // That distinction matters most right after a re-pin, since GXCore.getKv has to exist in the
    // version the DEPLOYMENT snapshotted, not the one appsscript.json names.
    if (params.action === 'paycalendar') {
      return jsonOut((function () {
        try {
          _ppCfgCache_ = null; _ppStartCache_ = null;   // report live, not a warm instance's memo
          var cfg = payPeriodCfg_();
          var pp  = currentPPStart_();
          return {
            ok: true, source: cfg.source, anchor: cfg.anchor, days: cfg.days,
            ppStart: pp.ppStartStr, ppEnd: pp.ppEndStr,
            readsRegistry: cfg.source === 'gxcore',
            gxcoreVersion: (function () { try { return GXCore.libVersion(); } catch (e) { return null; } })(),
          };
        } catch (e) {
          return { ok: false, error: e.message };
        }
      })(), params.callback);
    }
    // Which way sign-ins actually go, and who the cfg.lbLoginFallback=enforce flip would lock out.
    // Public: proves the write gate is really wired, including that a bogus user is actually
    // REFUSED. "hasRoleForApp:true" alone would be a comfortable lie.
    if (params.action === 'writeauthprobe') {
      return jsonOut(gxWriteAuthProbe_(), params.callback);
    }
    // Public: computed daily + monthly goals for all stores, keyed by Sales Dashboard names.
    // No auth required — consumed by greencross-dashboard for the current pay period.
    if (params.action === 'getdailygoals') {
      return jsonOut(getDailyGoals_(), params.callback);
    }

    // Public: store registry (incl. colors) from GX Core — single source. Colors aren't sensitive;
    // the frontend overlays these onto its hardcoded fallback so a Command Center color edit
    // propagates without an app deploy.
    if (params.action === 'gxstores') {
      return jsonOut(getGxStores_(), params.callback);
    }

    // ── One-time API key bootstrap (only works if key not yet set) ─
    if (params.action === 'initapikey') {
      var props = PropertiesService.getScriptProperties();
      if (props.getProperty('GC_API_READONLY_KEY')) {
        return jsonOut({ ok: false, error: 'Already initialized' }, params.callback);
      }
      var k = (params.key || '').trim();
      if (!k) return jsonOut({ ok: false, error: 'Missing key param' }, params.callback);
      props.setProperty('GC_API_READONLY_KEY', k);
      return jsonOut({ ok: true, msg: 'API key set' }, params.callback);
    }

    // GX_DEPLOY_SECRET is set from the Apps Script console (Project Settings → Script Properties),
    // and there is deliberately NO route to set it. There was one — an unauthenticated
    // initdeploysecret that refused once the property existed — and "already set → refuse" is inert
    // only for as long as the property stays set. A properties reset or a key rename re-arms it, and
    // the next caller then sets our secret to a value of their choosing: every publish fails closed
    // and Sales quietly renders stale revenue targets. Re-setting it is a console job.

    // ── Goal publishing to GX Core — DEPLOY-SECRET gated, not session gated ───────────────
    // These are machine routes: the nightly trigger and a deploy/console operator run them, and a
    // route that needs a browser session is a route nobody can run from a shell right after a
    // deploy. Same deploy-secret-only convention the suite uses for dev_claim/dev_update, and the
    // same secret GXCore.publishGoals itself demands — so this adds no new trust, it just moves the
    // existing one to the front door. Never returns the secret, and holds no auth fallback.
    if (params.action === 'publishgoals' || params.action === 'installtargetrefresh') {
      var _pgSecret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
      if (!_pgSecret) return jsonOut({ ok: false, error: 'GX_DEPLOY_SECRET is not set on this script' }, params.callback);
      if ((params.secret || '') !== _pgSecret) return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);

      if (params.action === 'installtargetrefresh') {
        // Idempotent; installs the nightly 3am refreshTargetsAll trigger, which is also what carries
        // the goal publish — see the tail of refreshTargetsAll.
        installTargetRefreshTrigger();
        return jsonOut({ ok: true, installed: 'refreshTargetsAll daily @ 3am PT (carries publishGoals)' }, params.callback);
      }

      // Publish now, and report whether the trigger that normally carries it actually exists. The
      // error is REPORTED rather than thrown: a publish diagnostic that 500s fails exactly when you
      // need it to tell you why nothing published.
      var _pgTrig = ScriptApp.getProjectTriggers()
        .filter(function (t) { return t.getHandlerFunction() === 'refreshTargetsAll'; }).length;
      var _pgCarrier = { handler: 'refreshTargetsAll', installed: _pgTrig > 0, count: _pgTrig };
      try {
        var _pg = publishGoalsToCore_();
        _pg.carrierTrigger = _pgCarrier;
        return jsonOut(_pg, params.callback);
      } catch (e) {
        // scrubSecrets_: publishGoalsToCore_ fetches GX Core with the deploy secret in the query
        // string, so UrlFetchApp's "Address unavailable: <url>" carries it into this catch.
        return jsonOut({ ok: false, error: scrubSecrets_((e && e.message) || e), carrierTrigger: _pgCarrier }, params.callback);
      }
    }

    // ── Discount RULES, for GX Crew — DEPLOY-SECRET gated ─────────────────────────────────
    // Which promotions count against a staff discount rate. They live here because they filter the
    // TRANSACTION data — the half of the incentive that stayed in Leaderboard — but they are edited
    // in Crew's settings tray alongside the thresholds, because to whoever is setting the scheme
    // they are one screen and one decision.
    //
    // READ-ONLY as of 2026-08-30. The rules moved to GX Core kv `discountRules`; GX Crew edits them
    // there through Core's secret-gated set_config, so the app-to-app WRITE into this app is gone —
    // and with it the dependency of a pay-affecting setting on this /exec being up.
    //
    // `discountrules` is KEPT anyway, as a diagnostic rather than a data source. It answers the one
    // question you actually ask when discount rates look wrong — "what rules is Leaderboard applying
    // right now, and where did it get them?" — because it returns getDiscountSettings_ with the
    // classified registry AND `source`. `source` reading 'property' or 'seed' is the whole tell that
    // this app has fallen back off Core and is scoring against a copy Crew cannot edit. Nothing else
    // in the suite can see that; Core only knows what it stores, not what we read.
    //
    // `discountrules_save` is kept ONLY to refuse in words: during the cutover a Crew build that has
    // not moved yet gets "edit it in Crew", not a silent success against a property nothing reads.
    if (params.action === 'discountrules' || params.action === 'discountrules_save') {
      var _drSecret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
      if (!_drSecret) return jsonOut({ ok: false, error: 'GX_DEPLOY_SECRET is not set on this script' }, params.callback);
      if ((params.secret || '') !== _drSecret) return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);
      return jsonOut(params.action === 'discountrules' ? getDiscountSettings_()
                                                       : saveDiscountSettings_(params), params.callback);
    }

    // ── Settled-days data source switch — DEPLOY-SECRET gated; see settledSalesRows_ ─────────────
    // No `set` reads it. `set=api` reads past days from gx-api (Cloudflare); `set=sheets` is the
    // rollback, no deploy. Validated against a list with indexOf, so `constructor` and friends fail.
    if (params.action === 'datasource') {
      var _dsSecret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
      if (!_dsSecret) return jsonOut({ ok: false, error: 'GX_DEPLOY_SECRET is not set on this script' }, params.callback);
      if ((params.secret || '') !== _dsSecret) return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);
      var _dsWas = salesDataSource_();
      if (params.set) {
        var _dsWant = String(params.set).trim().toLowerCase();
        if (SALES_DATA_SOURCES_.indexOf(_dsWant) === -1) {
          return jsonOut({ ok: false, error: 'set must be one of ' + SALES_DATA_SOURCES_.join(', '), got: _dsWant }, params.callback);
        }
        PropertiesService.getScriptProperties().setProperty(SALES_DATA_SOURCE_PROP_, _dsWant);
        return jsonOut({ ok: true, app: 'performance', was: _dsWas, now: salesDataSource_() }, params.callback);
      }
      return jsonOut({ ok: true, app: 'performance', now: _dsWas, last: lastSettledSource_() }, params.callback);
    }

    // Secret-gated, read-only: can this engine read GX Core's Leaderboard roster, which every role
    // and store check now depends on (lbCoreRoster_)? COUNTS ONLY -- no names. Does a LIVE read, so
    // "the cached copy is fine" cannot hide a read that has started failing.
    if (params.action === 'accessroster') {
      var _arSecret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
      if (!_arSecret) return jsonOut({ ok: false, error: 'GX_DEPLOY_SECRET is not set on this script' }, params.callback);
      if ((params.secret || '') !== _arSecret) return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);
      return jsonOut(lbRosterStatus_(), params.callback);
    }

    // Secret-gated, read-only: how today's per-employee targets were derived for one
    // store. Exists because the target is a per-person
    // rolling average, so "why is X's target above Y's" is only answerable from the
    // inputs — and clasp run is unavailable here, so diagnostics ship as web actions.
    if (params.action === 'emptargetdiag') {
      var _etSecret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
      if (!_etSecret) return jsonOut({ ok: false, error: 'GX_DEPLOY_SECRET is not set on this script' }, params.callback);
      if ((params.secret || '') !== _etSecret) return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);
      return jsonOut(diagEmpTargets_(params.store || STORES[0].slug, params.dow), params.callback);
    }

    // Secret-gated, read-only: what SPIFF is returning for one store and how much of it
    // survives the window filter and the roster join. Exists for the same reason as
    // emptargetdiag: "why is there no tick on this card" is only answerable from the inputs.
    if (params.action === 'spiffdiag') {
      var _spSecret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
      if (!_spSecret) return jsonOut({ ok: false, error: 'GX_DEPLOY_SECRET is not set on this script' }, params.callback);
      if ((params.secret || '') !== _spSecret) return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);
      return jsonOut(diagSpiff_(params.store || STORES[0].slug), params.callback);
    }

    // Secret-gated, read-only: which pacing layer is actually answering per store --
    // GX Core's shared engine, the local mirrored curve, or the LINEAR fallback. The
    // three are indistinguishable from expectedSalesFrac_'s return value alone.
    if (params.action === 'pacediag') {
      var _pdSecret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
      if (!_pdSecret) return jsonOut({ ok: false, error: 'GX_DEPLOY_SECRET is not set on this script' }, params.callback);
      if ((params.secret || '') !== _pdSecret) return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);
      return jsonOut(diagPace_(), params.callback);
    }

    // Secret-gated, read-only: why the "Today by hour" bars disagree with the SOLD number.
    // The bars for completed hours come from a per-store-per-day snapshot in ScriptProperties while
    // SOLD is always live, so those are the two numbers to put side by side — plus the live hour
    // buckets they are meant to agree with. Calls the SHIPPED hourFreezeDisplay_ rather than
    // re-deriving the rule here: a diagnostic that rebuilds the logic reports the logic it carries,
    // not the one running. WRITES NOTHING — the healed snapshot is shown, not persisted.
    if (params.action === 'hourdiag') {
      var _hdSecret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
      if (!_hdSecret) return jsonOut({ ok: false, error: 'GX_DEPLOY_SECRET is not set on this script' }, params.callback);
      if ((params.secret || '') !== _hdSecret) return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);
      return jsonOut(diagHourFreeze_(params.store || ''), params.callback);
    }

    // Remote kiosk reload. Secret-gated and placed ABOVE requireAuth_ on purpose: the reason to
    // reach for this is usually that a kiosk is showing something wrong, and needing to be signed
    // in on the right machine first is exactly the friction that makes a remote tool useless at the
    // moment it is wanted. There is a session-gated twin below for the same action, so a signed-in
    // owner/director can fire it from the app without a secret. ?store=river (or omit for all).
    if (params.action === 'kioskrefresh' && params.secret) {
      var _krSecret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
      if (!_krSecret) return jsonOut({ ok: false, error: 'GX_DEPLOY_SECRET is not set on this script' }, params.callback);
      if (params.secret !== _krSecret) return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);
      return jsonOut(bumpKioskRefresh_(params.store), params.callback);
    }

    // ── Read-only goals for Sales Dashboard (API key auth) ─
    if (params.action === 'goals') {
      var storedKey = PropertiesService.getScriptProperties().getProperty('GC_API_READONLY_KEY');
      if (storedKey && params.apiKey !== storedKey) {
        return jsonOut({ ok: false, error: 'Unauthorized' }, params.callback);
      }
      return jsonOut(getGoalsForDashboard_(), params.callback);
    }

    // ── Auth required from here ────────────────────────────
    const auth = requireAuth_(params);
    if (!auth.ok) return jsonOut(auth, params.callback);

    // ── Write authorization: ONE chokepoint, so it cannot be forgotten per endpoint ──
    // The signature above proves who you are; it does not prove you still have access. This
    // re-checks the GRANT in GX Core for mutating actions only. Reads fall straight through and
    // still fail open, so a Core hiccup can never blank a board at open. Ships dark (dry-run) --
    // see gxCheckWriteGrant_.
    if (gxIsWriteAction_(params.action)) {
      const grant = gxCheckWriteGrant_(auth, params.action);
      if (!grant.ok) return jsonOut(grant, params.callback);
    }

    // Management-only: does THIS project's session secret match GX Core's? Determines whether our
    // tokens are Core-verifiable at all. Reveals a hash, never the value.
    if (params.action === 'sessionfingerprint') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(gxSessionFingerprint_(), params.callback);
    }

    // Session-gated twin of the secret route above — so a signed-in owner/director can reload the
    // wall screens from the app on their phone, standing anywhere.
    if (params.action === 'kioskrefresh') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(bumpKioskRefresh_(params.store), params.callback);
    }

    // ── EOD guardrail (sales-cache tripwire) ───────────────
    // Dry-run on demand: compute cache-vs-Dutchie drift and return it WITHOUT filing a bug.
    if (params.action === 'eodguard') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(eodGuardCheck_(true), params.callback);
    }
    // Install the nightly trigger (idempotent) without opening the GAS editor.
    if (params.action === 'installeodguard') {
      requireRole_(auth, ['owner','director']);
      installEodGuardTrigger();
      return jsonOut({ ok: true, installed: 'eodGuardCheck_ daily @ UTC 15:xx' }, params.callback);
    }
    // Goal ledger (as-of goals): run the producer capture/lock now and return the current frozen shape.
    if (params.action === 'goalledger') {
      requireRole_(auth, ['owner','director']);
      var _lg = refreshGoalLedger_();
      _lg.currentShape = getFrozenPeriodGoal_(_lg.current);
      _lg.published = publishGoalsSafe_('goalledger');   // a freeze changes the shape getDailyGoals_ reads
      return jsonOut(_lg, params.callback);
    }
    // Backfill a closed period's frozen goal (reconstructed as-of), locked. ?pp=yyyy-mm-dd (period start).
    if (params.action === 'goalbackfill') {
      requireRole_(auth, ['owner','director']);
      if (!params.pp) return jsonOut({ ok: false, error: 'need pp=yyyy-mm-dd (period start)' }, params.callback);
      return jsonOut(backfillPeriodGoal_(params.pp), params.callback);
    }
    // Push the local goal ledger into GX Core's shared period_goals table (one-time backfill; idempotent).
    if (params.action === 'goalpush') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(pushLocalLedgerToCentral_(), params.callback);
    }
    // Bulk backfill the last N closed periods (reconstructed as-of), locked + pushed to central. Idempotent
    // (skips already-locked periods) and time-budgeted (~4.5 min) so it stays under the 6-min GAS limit —
    // re-call to continue walking back. ?n=<periods> (default 12, max 40). For unblocking Sales' getPeriodGoals.
    if (params.action === 'goalbackfillbulk') {
      requireRole_(auth, ['owner','director']);
      var _bn = Math.min(Math.max(parseInt(params.n || '12', 10) || 12, 1), 40);
      var _bt0 = Date.now();
      var _bcur = currentPPStart_(getProps_());
      var _bdone = [], _bskip = [];
      for (var _bk = 1; _bk <= _bn; _bk++) {
        if (Date.now() - _bt0 > 270000) break;   // ~4.5 min budget
        var _bStart = Utilities.formatDate(new Date(ppShift_(_bcur.ppStartMs, -_bk)), STORE_TZ, 'yyyy-MM-dd');
        var _bex = getFrozenPeriodGoal_(_bStart);
        if (_bex && _bex.locked) { _bskip.push(_bStart); continue; }
        try { backfillPeriodGoal_(_bStart); _bdone.push(_bStart); } catch (e) {}
      }
      return jsonOut({ ok: true, backfilled: _bdone, alreadyLocked: _bskip, earliest: _bdone.concat(_bskip).sort()[0] || null }, params.callback);
    }
    // Verify a central period_goals read. ?pp=yyyy-mm-dd (or any date in the period); ?store=slug for one row.
    if (params.action === 'goalpeek') {
      requireRole_(auth, ['owner','director']);
      try { return jsonOut({ ok: true, central: GXCore.getPeriodGoals(params.store || '', params.pp || '') }, params.callback); }
      catch (e) { return jsonOut({ ok: false, error: scrubSecrets_(e) }, params.callback); }   // a GXCore fetch throws the URL
    }
    // Bust the cached hourly-target distribution so it recomputes (e.g., after widening the sample /
    // adding smoothing). Next storetoday/director load re-fetches the same-DOW shape.
    if (params.action === 'bustdist') {
      requireRole_(auth, ['owner','director']);
      PropertiesService.getScriptProperties().deleteProperty(GC_HOURLY_DIST_KEY);
      return jsonOut({ ok: true, busted: 'GC_HOURLY_DIST_KEY' }, params.callback);
    }
    // Inspect/clear stored PP goal overrides. No slug → returns the current map (read-only). ?slug=river →
    // removes that store's override (fixes a phantom override that the settings UI saved by mistake).
    if (params.action === 'clearmanualgoal') {
      requireRole_(auth, ['owner','director']);
      var _mp = getProps_();
      var _m = {}; try { _m = JSON.parse(_mp.getProperty(GC_MANUAL_PP_KEY) || '{}'); } catch (e) {}
      if (!params.slug) return jsonOut({ ok: true, current: _m }, params.callback);
      var _had = _m.hasOwnProperty(params.slug);
      delete _m[params.slug];
      _mp.setProperty(GC_MANUAL_PP_KEY, JSON.stringify(_m));
      var _mpub = publishGoalsSafe_('clearmanualgoal');   // clearing an override restores that store's stretch
      return jsonOut({ ok: true, cleared: params.slug, had: _had, remaining: _m, published: _mpub }, params.callback);
    }


    // ── Director endpoints ─────────────────────────────────
    if (params.action === 'directorall') {
      requireRole_(auth, ['owner','director']);
      const period = params.period || 'mtd';

      // Serve from proactive cache — set by the 5-minute time trigger.
      // Browser requests make zero Dutchie UrlFetch calls when cache is warm.
      const dirCacheKey = 'gc_dirall_v2_' + period;
      const dirCache    = CacheService.getScriptCache();
      const hardRefresh = params.refresh === '1' || params.refresh === true;
      if (!hardRefresh) {
        try {
          const chunks = getChunkedCache_(dirCache, dirCacheKey);
          if (chunks) return jsonOut(JSON.parse(chunks), params.callback);
        } catch(e) { /* cache miss or parse error — fall through to fetch */ }
      }

      // Cache cold (or hard refresh) — fetch now and warm it. hardRefresh re-pulls
      // + re-locks the day cache (retroactive-return case).
      const result = buildDirectorAll_(period, hardRefresh);
      saveChunkedCache_(dirCache, dirCacheKey, JSON.stringify(result), DIRECTOR_CACHE_TTL_S);
      return jsonOut(result, params.callback);
    }
    if (params.action === 'directorsummary') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(getDirectorSummary(params), params.callback);
    }
    if (params.action === 'directorstores') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(getDirectorStores(params), params.callback);
    }
    if (params.action === 'directorstaff') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(getDirectorStaff(params), params.callback);
    }
    if (params.action === 'directoralerts') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(getDirectorAlerts(), params.callback);
    }
    if (params.action === 'leaderboardstaff') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(getLeaderboardStaff(params), params.callback);
    }

    if (params.action === 'aggticker') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(getAggTicker_(), params.callback);
    }

    // Floor-operated refresh: anyone who can see this store's kiosk can drop its cached response.
    // requireStore_ does the scoping (a store manager gets their own store only). See bustKioskCache_
    // for why this is NOT gated as a write.
    if (params.action === 'kioskbust') {
      var _kbStore = requireStore_(auth, params.store);
      return jsonOut(bustKioskCache_(_kbStore.slug), params.callback);
    }

    // ── Store / Kiosk endpoints ────────────────────────────
    /* The whole kiosk board in one request — today + leaderboard + trophies. The three routes
       below still exist and still answer: the 60-second ticker poll uses storetoday with a sinceTs
       cursor and the 5-minute refresh uses storeleaderboard, and neither of those wants a bundle.
       This is the MOUNT path — see getKioskAll_ for why a part that fails must not blank a board. */
    if (params.action === 'kioskall') {
      const kaStore = requireStore_(auth, params.store);
      return jsonOut(getKioskAll_(kaStore, params), params.callback);
    }
    if (params.action === 'storetoday') {
      const store    = requireStore_(auth, params.store);
      const todayRes = getStoreToday(store, params);
      todayRes.eomKey = (getEomCurrent_() || {}).employeeKey || null;
      return jsonOut(todayRes, params.callback);
    }
    if (params.action === 'storeleaderboard') {
      const store  = requireStore_(auth, params.store);
      const lbRes  = getStoreLeaderboard(store, params);
      lbRes.eomKey = (getEomCurrent_() || {}).employeeKey || null;
      return jsonOut(lbRes, params.callback);
    }
    if (params.action === 'badgedetail') {
      const bdStore = requireStore_(auth, params.store);
      return jsonOut(getBadgeDetail(bdStore, params), params.callback);
    }
    if (params.action === 'storebadges') {
      const store = requireStore_(auth, params.store);
      return jsonOut(getStoreBadges(store, params), params.callback);
    }

    // ── Employee roster ────────────────────────────────────
    if (params.action === 'syncemployees') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(syncEmployeeRoster_(), params.callback);
    }

    if (params.action === 'refreshtargets') {
      requireRole_(auth, ['owner','director']);
      var _rt = recalculateGoals_();
      _rt.published = publishGoalsSafe_('refreshtargets');
      return jsonOut(_rt, params.callback);
    }
    if (params.action === 'recalculategoals') {
      requireRole_(auth, ['owner','director']);
      var rollingResult = recalculateGoals_();
      var yoyResult     = recalculateYoYGoals_();
      return jsonOut({ ok: rollingResult.ok && yoyResult.ok, rolling: rollingResult, yoy: yoyResult }, params.callback);
    }
    if (params.action === 'recalculateyoygoals') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(recalculateYoYGoals_(), params.callback);
    }
    if (params.action === 'prefetchyoy1') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(prefetchYoY1_(), params.callback);
    }
    if (params.action === 'ppseries') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(getPPSeries_(params.store || 'baseline', parseInt(params.n, 10) || 26), params.callback);
    }
    // ── Period Standings (managers + directors) ────────────
    if (params.action === 'standings') {
      requireRole_(auth, ['owner','director','store_manager','asst_manager']);
      return jsonOut(getStandings_(params.refresh === '1' || params.refresh === true), params.callback);
    }
    // ── Plan management ────────────────────────────────────
    if (params.action === 'setplan') {
      requireRole_(auth, ['owner','director']);
      var _sp = setStorePlan(params);
      _sp.published = publishGoalsSafe_('setplan');   // plans are getDailyGoals_'s fallback branch
      return jsonOut(_sp, params.callback);
    }

    if (params.action === 'getsettings') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(getSettings_(params), params.callback);
    }
    if (params.action === 'savesettings') {
      requireRole_(auth, ['owner','director']);
      var _ss = saveSettings_(params);
      // Only the stretch multiplier moves the goal numbers; the other settings this route owns do
      // not, and getDailyGoals_ is a 6-store recompute we should not put in front of every save.
      if (params.stretch !== undefined && _ss && _ss.ok !== false) _ss.published = publishGoalsSafe_('savesettings:stretch');
      return jsonOut(_ss, params.callback);
    }
    if (params.action === 'savemanualgoals') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(saveManualGoals_(params), params.callback);
    }
    // Diagnostic: logs one raw transaction to Apps Script execution log.
    // Director-only. Dumps Script Property keys + goal cache structure.
    if (params.action === 'goalsdiag') {
      requireRole_(auth, ['owner','director']);
      var props = PropertiesService.getScriptProperties();
      var allKeys = Object.keys(props.getProperties());
      var cacheRaw = props.getProperty('GC_GOALS_CACHE_JSON') || '{}';
      var cache = Object.create(null);
      try { cache = JSON.parse(cacheRaw); } catch(e) {}
      var result = Object.create(null);
      ['baseline','century'].forEach(function(slug) {
        var g = cache[slug] || {};
        result[slug] = { ppGoal: g.ppGoal, dowAvg: g.dowAvg, computedAt: g.computedAt };
      });
      return jsonOut({ propKeys: allKeys, goalsBySlug: result, cacheTopKeys: Object.keys(cache) }, params.callback);
    }
    if (params.action === 'storediag') {
      requireRole_(auth, ['owner','director']);
      var diagSlug = params.store || 'river';
      var diagProps = PropertiesService.getScriptProperties();
      var stretch   = getStretchMultiplier_();

      // Rolling cache (stored as { ppStart, goals: { slug: {...} } })
      var rollingCache = {};
      try { rollingCache = JSON.parse(diagProps.getProperty(GC_GOALS_CACHE_KEY) || '{}'); } catch(e2) {}
      var gr = (rollingCache.goals && rollingCache.goals[diagSlug]) || {};

      // YoY cache
      var yoyCache = {};
      try { yoyCache = JSON.parse(diagProps.getProperty(GC_YOY_GOALS_KEY) || '{}'); } catch(e2) {}
      var gy = (yoyCache.goals && yoyCache.goals[diagSlug]) || {};

      // Y1 sub-cache
      var y1Cache = {};
      try { y1Cache = JSON.parse(diagProps.getProperty(GC_YOY1_CACHE_KEY) || '{}'); } catch(e2) {}
      var y1PP  = (y1Cache.ppTotals  && y1Cache.ppTotals[diagSlug])  || 0;
      var y1Dow = (y1Cache.dowAvg    && y1Cache.dowAvg[diagSlug])    || {};

      // Resolved goal (what the kiosk actually uses)
      var resolved = resolveGoal_(diagSlug);
      var pt = ptNow_();

      return jsonOut({
        store:      diagSlug,
        stretch:    stretch,
        y1CacheKey: y1Cache.key || null,
        y1PP:       Math.round(y1PP),   // same-season floor (raw year-ago avg)
        rolling: {
          ppGoal:    gr.ppGoal  || 0,
          monthly:   gr.monthly || 0,
          dowAvg:    gr.dowAvg  || {},
          computedAt: gr.computedAt || null,
        },
        yoy: {
          ppGoal:    gy.ppGoal  || 0,
          monthly:   gy.monthly || 0,
          dowAvg:    gy.dowAvg  || {},
          yoyFrom:   gy.yoyFrom || null,
          yoyTo:     gy.yoyTo   || null,
          computedAt: gy.computedAt || null,
        },
        resolved: {
          effectivePP: resolved.effectivePP,
          useManual:   resolved.useManual,
          stretch:     resolved.stretch,
          dowAvg:      resolved.g.dowAvg || {},
          todayDow:    pt.dow,
          todayGoal:   getDailyGoal_(diagSlug),
        },
      }, params.callback);
    }

    // Director-only. Call from browser: ?action=txdiag&store=baseline&token=TOKEN
    if (params.action === 'txdiag') {
      requireRole_(auth, ['owner','director']);
      var diagSlug  = params.store || STORES[0].slug;
      var diagRange = getDateRange_('mtd');
      var diagTxns  = fetchStoreTransactions_(diagSlug, diagRange.fromUTC, diagRange.toUTC);
      // Find a transaction that has a non-zero discount
      var diagTx = diagTxns.find(function(t) { return txDiscount_(t) > 0; }) || diagTxns[0];
      if (diagTx) {
        Logger.log('=== RAW TRANSACTION (store: ' + diagSlug + ') ===');
        Logger.log(JSON.stringify(diagTx, null, 2));
      } else {
        Logger.log('No transactions found for ' + diagSlug);
      }
      return jsonOut({ ok: true, found: !!diagTx, store: diagSlug,
        discountFields: diagTx ? {
          totalDiscount: diagTx.totalDiscount,
          discountTotal: diagTx.discountTotal,
          discounts:     diagTx.discounts,
          lineItemSample: (diagTx.items || diagTx.lineItems || diagTx.lineitemList || []).slice(0,2),
        } : null
      }, params.callback);
    }

    // Director-only. Enumerate distinct discount names booked in the current pay
    // period so we can see exactly how loyalty is recorded. ?action=discnames&token=TOKEN
    if (params.action === 'discnames') {
      requireRole_(auth, ['owner','director']);
      var _dprops = getProps_();
      var _dcur   = currentPPStart_(_dprops);
      var _drange = { fromUTC: new Date(_dcur.ppStartMs).toISOString(),
                      toUTC:   new Date(_dcur.ppEndMs).toISOString() };
      var _dbyStore = fetchAllStoresTransactions_(_drange);
      var _dnames = Object.create(null);   // discountName -> { count, amount, sampleKeys, sample, excluded }
      var _dgrand = { txTotal: 0, txWithDiscount: 0, totalDiscount: 0 };
      Object.keys(_dbyStore).forEach(function(_slug) {
        (_dbyStore[_slug] || []).forEach(function(_tx) {
          _dgrand.txTotal++;
          var _td = txDiscount_(_tx);
          if (_td > 0) _dgrand.txWithDiscount++;
          _dgrand.totalDiscount += _td;
          (_tx.discounts || []).forEach(function(_d) {
            var _nm = _d.discountName || _d.discountReason || '(unnamed)';
            if (!_dnames[_nm]) _dnames[_nm] = {
              count: 0, amount: 0,
              sampleKeys: Object.keys(_d),
              sample: _d,
              excluded: EXCLUDED_DISCOUNT_KEYWORDS.some(function(_kw) {
                return _nm.toLowerCase().indexOf(_kw) !== -1; }),
            };
            _dnames[_nm].count++;
            _dnames[_nm].amount += Number(_d.amount || 0);
          });
        });
      });
      Object.keys(_dnames).forEach(function(_n) { _dnames[_n].amount = Math.round(_dnames[_n].amount * 100) / 100; });
      _dgrand.totalDiscount = Math.round(_dgrand.totalDiscount * 100) / 100;
      return jsonOut({ ok: true,
        ppStart: Utilities.formatDate(new Date(_dcur.ppStartMs), STORE_TZ, 'yyyy-MM-dd'),
        grand: _dgrand, names: _dnames, currentExclusions: EXCLUDED_DISCOUNT_KEYWORDS }, params.callback);
    }

    // Director-only. Probe Dutchie for a discount-definitions endpoint (with Type)
    // so we can classify discounts live. ?action=discdefs&token=TOKEN[&store=baseline]
    if (params.action === 'discdefs') {
      requireRole_(auth, ['owner','director']);
      var _ddSlug = params.store || STORES[0].slug;
      var _ddKey  = getDutchieStoreKey_(_ddSlug);
      var _dd   = dutchieFetch_(_ddKey, '/reporting/discounts', {});
      var _arr  = Array.isArray(_dd) ? _dd : (_dd.data || _dd.discounts || _dd.items || []);
      var _byMethod = {}, _byAppMethod = {};
      var _rows = (_arr || []).map(function(_x) {
        var _dm = _x.discountMethod || '(none)', _am = _x.applicationMethod || '(none)';
        _byMethod[_dm]    = (_byMethod[_dm]    || 0) + 1;
        _byAppMethod[_am] = (_byAppMethod[_am] || 0) + 1;
        return {
          id: _x.discountId, name: _x.discountName, code: _x.discountCode || '',
          discountType: _x.discountType, discountMethod: _dm, applicationMethod: _am,
          isActive: _x.isActive, isDeleted: _x.isDeleted,
        };
      });
      return jsonOut({ ok: true, store: _ddSlug, count: _rows.length,
        byDiscountMethod: _byMethod, byApplicationMethod: _byAppMethod, rows: _rows }, params.callback);
    }

    // Director-only. Union the discount registry across ALL stores and join it
    // against this pay period's actual discount usage, with a derived class.
    // ?action=discaudit&token=TOKEN
    if (params.action === 'discaudit') {
      requireRole_(auth, ['owner','director']);
      var _daReg = Object.create(null);   // discountName -> { appMethod, code }  (tx discountId is always 0, so join by name)
      STORES.forEach(function(_st) {
        try {
          var _k = getDutchieStoreKey_(_st.slug);
          var _d = dutchieFetch_(_k, '/reporting/discounts', {});
          var _arr = Array.isArray(_d) ? _d : (_d.data || _d.discounts || _d.items || []);
          (_arr || []).forEach(function(_x) {
            var _nm = _x.discountName;
            if (_nm && !_daReg[_nm]) _daReg[_nm] = { appMethod: _x.applicationMethod || '', code: _x.discountCode || '' };
          });
        } catch (_e) {}
      });
      var _daProps = getProps_();
      var _daCur   = currentPPStart_(_daProps);
      var _daRange = { fromUTC: new Date(_daCur.ppStartMs).toISOString(),
                       toUTC:   new Date(_daCur.ppEndMs).toISOString() };
      var _daByStore = fetchAllStoresTransactions_(_daRange);
      var _daUsage = Object.create(null);   // discountName -> { count, amount }
      Object.keys(_daByStore).forEach(function(_slug) {
        (_daByStore[_slug] || []).forEach(function(_tx) {
          (_tx.discounts || []).forEach(function(_dd) {
            var _nm = _dd.discountName || _dd.discountReason || '(unnamed)';
            if (!_daUsage[_nm]) _daUsage[_nm] = { count: 0, amount: 0 };
            _daUsage[_nm].count++;
            _daUsage[_nm].amount += Number(_dd.amount || 0);
          });
        });
      });
      var _daRows = Object.keys(_daUsage).map(function(_nm) {
        var _u = _daUsage[_nm], _r = _daReg[_nm];
        var _app = _r ? _r.appMethod : '(NOT IN REGISTRY)';
        var _isLoyalty = /redemption/i.test(_nm);
        var _klass = _app === 'Automatic' ? 'Automatic'
                   : (_isLoyalty ? 'Loyalty'
                   : (_app === '(NOT IN REGISTRY)' ? 'Unknown' : _app));   // Code / Manual
        return { name: _nm, code: _r ? _r.code : '', count: _u.count,
          amount: Math.round(_u.amount * 100) / 100, appMethod: _app, klass: _klass };
      }).sort(function(a, b) { return b.amount - a.amount; });
      return jsonOut({ ok: true, registrySize: Object.keys(_daReg).length,
        ppStart: Utilities.formatDate(new Date(_daCur.ppStartMs), STORE_TZ, 'yyyy-MM-dd'),
        rows: _daRows }, params.callback);
    }

    // Director-only. Per-seller Veteran-discount distribution over a window, to
    // inform a realistic incentive target. ?action=vetaudit&token=TOKEN[&days=30]
    if (params.action === 'vetaudit') {
      requireRole_(auth, ['owner','director']);
      var _vaDays = parseInt(params.days, 10) || 30;
      var _vaStats = computeVetStats_(_vaDays, 20);
      var _vaRows = _vaStats.rows.slice().sort(function(a, b){ return b.vetRate - a.vetRate; });
      function _pct(arr, p) { if (!arr.length) return 0; var s = arr.slice().sort(function(a,b){return a-b;}); var i = Math.min(s.length-1, Math.floor(p/100*s.length)); return s[i]; }
      function _mean(a){ return a.length ? Math.round(a.reduce(function(x,y){return x+y;},0)/a.length*100)/100 : 0; }
      var _vr = _vaRows.map(function(r){return r.vetRate;});
      var _br = _vaRows.map(function(r){return r.bdtRate;});
      return jsonOut({ ok: true, days: _vaStats.days, sellers: _vaRows.length,
        storeMedians: _vaStats.storeMedians,
        vetRateDist: { mean:_mean(_vr), p50:_pct(_vr,50), p75:_pct(_vr,75), p90:_pct(_vr,90), max:_vr.length?Math.max.apply(null,_vr):0 },
        bdtRateDist: { mean:_mean(_br), p50:_pct(_br,50), p75:_pct(_br,75), p90:_pct(_br,90), max:_br.length?Math.max.apply(null,_br):0 },
        rows: _vaRows }, params.callback);
    }

    // Director/owner. Veteran-discount investigate flags (peer-relative share-of-orders).
    // Shown below Top Performers on the director view. ?action=vetflags&token=TOKEN[&days=30]
    if (params.action === 'vetflags') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(vetFlags_(parseInt(params.days, 10) || 30, {}), params.callback);
    }

    // Director-only. Probe whether transactions expose customer identity / a Vet
    // profile flag (for a future "unverified vet discount" metric). Read-only,
    // dumps only field NAMES + coarse shape — no customer PII values.
    // ?action=custprobe&token=TOKEN[&store=baseline]
    if (params.action === 'custprobe') {
      requireRole_(auth, ['owner','director']);
      var _cpSlug  = params.store || STORES[0].slug;
      var _cpRange = getDateRange_('mtd');
      var _cpTxns  = fetchStoreTransactions_(_cpSlug, _cpRange.fromUTC, _cpRange.toUTC);
      var _cpVet   = null, _cpAny = _cpTxns[0] || null;
      for (var _i = 0; _i < _cpTxns.length; _i++) {
        var _dl = _cpTxns[_i].discounts || [];
        if (_dl.some(function(d){ return /veteran/i.test(d.discountName || ''); })) { _cpVet = _cpTxns[_i]; break; }
      }
      function _custShape(tx) {
        if (!tx) return null;
        var topKeys = Object.keys(tx).filter(function(k){ return /customer|loyalt|member|patient|medical|profile|consumer/i.test(k); });
        var shape = Object.create(null);
        topKeys.forEach(function(k){
          var v = tx[k];
          shape[k] = (v && typeof v === 'object') ? { _keys: Object.keys(v) } : (typeof v);
        });
        return { customerRelatedTopKeys: topKeys, shape: shape, allTopKeysCount: Object.keys(tx).length };
      }
      return jsonOut({ ok: true, store: _cpSlug, vetTxnFound: !!_cpVet,
        vetTxnCustomerShape: _custShape(_cpVet), anyTxnCustomerShape: _custShape(_cpAny) }, params.callback);
    }

    // ── Discount settings (incentive exclusions) — director/owner only ──
    if (params.action === 'discountsettings') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(getDiscountSettings_(), params.callback);
    }
    // Kept as an explicit refusal, not a writer — the overrides live in GX Core kv `discountRules`
    // and are edited in GX Crew. saveDiscountSettings_ explains why there is no write-through.
    if (params.action === 'savediscountsettings') {
      requireRole_(auth, ['owner','director']);
      return jsonOut(saveDiscountSettings_(params), params.callback);
    }
    if (params.action === 'refreshdiscounts') {
      requireRole_(auth, ['owner','director']);
      var _rdReg = buildDiscountRegistry_();
      return jsonOut({ ok: true, builtAt: _rdReg.builtAt,
        count: Object.keys(_rdReg.byName || {}).length }, params.callback);
    }

    // 'saveeom' removed: Employee of the Month is set in Crew and stored in GX Core as cfg.eom,
    // keyed on employee_id. Nothing in this app writes it any more, and leaving a live write route
    // for a value this app no longer owns is how two sources of truth come back. The read path
    // (getEomCurrent_) still honors the old GC_EOM_KEY property, but only if Crew has never
    // written cfg.eom -- which it now has.

    // Changing a face needs that person's own OLCC permit, and a permit must never ride in a URL, so
    // the GET/JSONP door REFUSES both writes. The only way in is doPost 'avatarwrite', which verifies
    // and writes in one call. Do not route these back to saveAvatarConfig_/clearAvatarConfig_.
    if (params.action === 'saveavatar' || params.action === 'clearavatar') {
      return jsonOut({ ok: false, code: 'permit_required',
        error: 'Changing a face needs the person\'s own permit number. Reload the kiosk and try again.' }, params.callback);
    }
    // Lightweight endpoint for the avatar picker — all authenticated roles.
    // Returns the employee roster + avatar config map without computing goals.
    if (params.action === 'getavatardata') {
      var avRoster  = getEmployeeRoster_();
      var avEmpMap  = {};
      STORES.forEach(function(store) {
        (avRoster[store.slug] || []).forEach(function(emp) {
          var key = nameToKey_(emp.name);
          if (!avEmpMap[key] && emp.name && emp.name !== 'Unknown') {
            avEmpMap[key] = { key: key, name: emp.name, store: store.name, dutchieId: String(emp.id || '') };
          }
        });
      });
      var avEmployees = Object.values(avEmpMap).sort(function(a, b) { return a.name.localeCompare(b.name); });
      var allAvEmployees = avEmployees.concat(getManagementEmployees_());
      return jsonOut({ ok: true, employees: allAvEmployees, avatarConfigs: resolveAvatarConfigs_(allAvEmployees, getAvatarConfigs_()) }, params.callback);
    }

    // ── Admin ───────────────────────────────────────────────
    // setuser was REMOVED 2026-09-15 with the local password list: people are managed in GX Core.
    // setstorekeys was REMOVED 2026-08-31. This app no longer stores a Dutchie key: it asks GX Core
    // for one over ?action=dutchie_keys and caches it for ten minutes. A route that writes a
    // property nothing reads is not harmless -- it is a loaded gun for whoever finds it and
    // concludes that rotating here does something.

    // ── Historical EOD snapshots ───────────────────────────
    if (params.action === 'historicaldir') {
      requireRole_(auth, ['owner','director']);
      var dateStr = (params.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return jsonOut({ ok: false, error: 'Invalid date — expected YYYY-MM-DD' }, params.callback);
      }
      return jsonOut(getHistoricalDirector_(dateStr), params.callback);
    }

    if (params.action === 'bugreport') {
      return jsonOut(handleBugReport_(params), params.callback);
    }

    if (params.action === 'renew') {
      // Silently re-issue a fresh session token (used by the client heartbeat) -- but only while the
      // person still has access. See renewSession_ for the grant re-check and why a Core ERROR still renews.
      return jsonOut(renewSession_(auth), params.callback);
    }

    if (params.action === 'setuptrigger') {
      requireRole_(auth, ['owner','director']);
      setupDirectorTrigger();
      return jsonOut({ ok: true, message: 'Trigger installed and cache warmed.' }, params.callback);
    }

    // Re-pull + rewrite EOD snapshots for the last N days (repairs historical
    // per-employee txns on snapshots taken before that field was captured).
    // Uses backfillDateRange_ — parallel fetchAll batches, safe for 31 days.
    if (params.action === 'backfillsnapshots') {
      requireRole_(auth, ['owner','director']);
      var _bfDays = Math.min(Math.max(parseInt(params.days, 10) || 7, 1), 31);
      var _bfFrom = Utilities.formatDate(new Date(Date.now() - _bfDays * 86400000), STORE_TZ, 'yyyy-MM-dd');
      backfillDateRange_(_bfFrom);   // toDateStr defaults to yesterday
      return jsonOut({ ok: true, message: 'Backfilled snapshots from ' + _bfFrom + ' through yesterday.' }, params.callback);
    }

    return jsonOut({ ok: false, error: 'Unknown action: ' + params.action }, params.callback);

  } catch(err) {
    /* SCRUBBED, because this text is PRINTED ON A WALL SCREEN. Three of this app's URLs carry a
       secret in their query string -- GX_CONNECTOR_SECRET on dutchie_keys (the one route that
       returns Dutchie credentials) and GX_DEPLOY_SECRET on app_roster and gxCoreRoute_ -- and when
       UrlFetchApp cannot reach a host it does not return a status, it THROWS, with Google's own
       message: "Address unavailable: <the whole url>". Unscrubbed, that lands in the kiosk's error
       banner in front of the whole shop. Reported by SPIFF via core-admin, 2026-09-15.
       Each of the three also scrubs at its own fetch, so nothing secret is inside a thrown message
       in the first place; this is the backstop that covers the route added next year. */
    Logger.log('doGet error: ' + scrubSecrets_(err && err.message || err) + '\n' + (err && err.stack || ''));
    return jsonOut({ ok: false, error: scrubSecrets_(err && err.message || err) }, params.callback);
  }
}

// ============================================================
// JSONP WRAPPER
// ============================================================

/**
 * POST door, for ONE action: a bug report with its screenshot attached.
 *
 * WHY IT EXISTS. Every other call to this app is a JSONP GET, which cannot carry an image. The shared
 * bug form used to upload the picture straight to GX Core with THIS app's session token -- and GX Core
 * validates with GC_SESSION_SECRET while this app signs with GC_PERF_SESSION_SECRET, so every
 * Leaderboard screenshot was refused. The report itself still filed, which is why nobody saw it fail.
 * Sending the image here, on a session this app can verify, and letting gxIngestBug store it needs no
 * change to GX Core and no second key.
 *
 * Deliberately narrow: an unknown action is refused, and the session is checked exactly as doGet
 * checks it before `bugreport`. Nothing else is reachable through this door.
 */
function doPost(e) {
  var body;
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}') || {}; }
  catch (err) { return jsonOut({ ok: false, error: 'Request body is not JSON' }); }
  try {
    // Public, like login: the code IS the credential, and GX Core checks it (see handoffLogin_).
    if (body.action === 'handoff_login') return jsonOut(handoffLogin_(body));
    if (body.action !== 'bugreport' && body.action !== 'avatarwrite') {
      return jsonOut({ ok: false, error: 'Unknown action: ' + body.action });
    }
    var auth = requireAuth_(body);
    if (!auth.ok) return jsonOut(auth);
    if (body.action === 'avatarwrite') {
      // Same write-grant chokepoint doGet applies, then the permit check and the write in ONE call.
      var grant = gxCheckWriteGrant_(auth, 'saveavatar');
      if (!grant.ok) return jsonOut(grant);
      return jsonOut(avatarWriteWithPermit_(body, auth));
    }
    return jsonOut(handleBugReport_(body));
  } catch (err) {
    Logger.log('doPost error: ' + scrubSecrets_((err && err.message) || err));
    return jsonOut({ ok: false, error: scrubSecrets_((err && err.message) || err) });   // see doGet's catch
  }
}

/**
 * Take any secret back out of a message before it is shown or logged.
 *
 * The shape it exists for is not ours to control: UrlFetchApp throws "Address unavailable: <url>"
 * with the full query string when it cannot reach a host, so a secret WE put in a URL comes back to
 * us inside Google's exception text. Same helper and same pattern as SPIFF (Code.gs) and GX Crew.
 *
 * TWO THINGS THE OBVIOUS VERSION GETS WRONG, and this app can be bitten by both.
 *
 * 1. NOT ANCHORED to `?` or `&`. This app's highest-value secret travels as `connector_secret=`, so
 *    an anchored form matches nothing -- `secret=` there follows an underscore, not a separator.
 *    Matching the bare parameter name catches the prefixed and unprefixed spellings alike.
 *
 * 2. EVERY NAME THE SESSION TOKEN ARRIVES UNDER. requireAuth_ accepts `token`, `session` OR `auth`
 *    (auth.gs:86), so a scrub that knows only about `token=` leaves two thirds of the door open.
 *    That was true of this helper for its first hour.
 *
 * DERIVE THE NAMES FROM requireAuth_, DO NOT COPY ANOTHER APP'S REGEX -- not even the best one.
 * When core-admin compared all four on 2026-09-15, inventory, sales and crew ALL missed `session=`
 * and two also missed `auth=`, although each of their own auth call sites reads the same three
 * names. The suite converged on a good-looking regex that nobody had checked against the door it
 * guards. If this app ever teaches requireAuth_ a fourth name, that name belongs here in the same
 * commit; the list above is not decoration, it is the call site written twice.
 */
function scrubSecrets_(msg) {
  return String((msg && msg.message) || msg || '')
    .replace(/(secret|token|session|auth|key|pass|password)=[^&\s"']*/gi, '$1=[redacted]');
}

/* ── EVERY EMAIL LEAVES THROUGH HERE ─────────────────────────────────────────────────────────────
 *
 * v1.851 put scrubSecrets_ on both router catches, and that fixed REPLIES. Mail was never counted,
 * and mail is the worse exit of the two: a screen shows an error to one person and is gone, an
 * email sits in a mailbox, gets forwarded, and stays searchable for years.
 *
 * The leak is not hypothetical here. bugNotify_'s body interpolates `res.mail_error` — an error
 * string handed back by GX Core, which is a different project's exception text — and the shape this
 * whole file guards against is exactly that: UrlFetchApp throws "Address unavailable: <the whole
 * url>", query string and all, so a secret WE put in a URL comes back inside somebody's error
 * message. One hop further away does not make it safer.
 *
 * ONE EXIT, NOT A SCRUB AT EACH CALL SITE, and that is the point rather than tidiness. Crew had a
 * correct, derived, tested scrub and still shipped seven sends with exactly one scrubbed — the one
 * somebody had gone looking at. A scrub at one exit says nothing about a second exit, and the next
 * person to add a send will not read this comment. Funnel it and the question stops being asked.
 *
 * IDEMPOTENT ON PURPOSE: scrubSecrets_ replaces `name=<value>` with `name=[redacted]`, and
 * `[redacted]` contains no `=`, so a caller that already scrubbed stays correct rather than
 * double-mangling. That is what lets a call site scrub for its own reasons without coordinating.
 *
 * Copies the message rather than mutating the caller's object — a caller that builds one payload
 * and reuses it must not find its own fields rewritten underneath it.
 */
function sendMail_(msg) {
  var m = {}, k;
  for (k in msg) if (Object.prototype.hasOwnProperty.call(msg, k)) m[k] = msg[k];
  ['subject', 'body', 'htmlBody'].forEach(function (f) {
    if (m[f] != null) m[f] = scrubSecrets_(m[f]);
  });
  MailApp.sendEmail(m);
}

/* ── EVERY REPLY LEAVES THROUGH HERE, AND IT SCRUBS THE FINISHED BODY ────────────────────────────
 *
 * v1.851 put scrubSecrets_ on the two router catches, and this repo's own note to core-admin on
 * 2026-09-15 said why that is not enough: the leak is not one catch. Handlers return
 * {ok:false, error: …} and hand it straight to jsonOut without ever passing a router catch, so a
 * router-only scrub leaves every one of those leaking. That argument was right, it was accepted,
 * and GX Core and Crew both acted on it by scrubbing at the single reply builder — while the repo
 * that made it kept fixing catches one at a time.
 *
 * Scrubbing the SERIALIZED body instead of each field makes the rule true by construction: no reply
 * can carry `secret=…` out of this app, whatever route built it and whether or not anyone
 * remembered. The hand-scrubbed catches upstream stay — scrubSecrets_ is idempotent — and they are
 * now belt to this brace rather than the only fence.
 *
 * SAFE ON JSON because the pattern stops at a quote: `[^&\s"']*` cannot run past the end of a string
 * value, so a redaction never eats a closing `"` and the body stays parseable. `[redacted]` adds no
 * character JSON cares about.
 */
function jsonOut(data, callback) {
  const json = scrubSecrets_(JSON.stringify(data));
  if (callback) {
    return ContentService
      .createTextOutput(callback + '(' + json + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

// ── ONE-TIME: install daily roster refresh trigger ────────────
// Select this function in the Script Editor dropdown and click Run.
// Requires: Review Permissions → allow "Manage triggers" scope.
function installRosterTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'syncEmployeeRoster_')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncEmployeeRoster_')
    .timeBased()
    .everyDays(1)
    .atHour(6)
    .create();
  Logger.log('Daily roster trigger installed (6am PT).');
}

function bootstrapStorePlans() {
  setStorePlans_({
    baseline:   { monthly: 255000, daily: 8500 },
    center:     { monthly: 246000, daily: 8200 },
    century:    { monthly: 204000, daily: 6800 },
    commercial: { monthly: 216000, daily: 7200 },
    portland:   { monthly: 237000, daily: 7900 },
    river:      { monthly: 252000, daily: 8400 },
  });
  Logger.log('Store plans saved.');
}

function bootstrapStoreKeys() {
  // Keys are not managed here AT ALL any more (2026-08-31). GX Core holds the only copy; this app
  // fetches one per ten minutes over ?action=dutchie_keys and stores nothing. To rotate, set
  // DUTCHIE_STORE_KEYS_JSON in GX CORE -- doing it here would change nothing anywhere.
  Logger.log('bootstrapStoreKeys: nothing to do — GX Core is the only holder of Dutchie keys.');
}

// ============================================================
// EMPLOYEE ROSTER
// ============================================================

/**
 * Returns the cached employee roster from ScriptProperties.
 * Shape: { "baseline": [{id, name, initials}, ...], "center": [...], ... }
 */
function getEmployeeRoster_() {
  const raw = PropertiesService.getScriptProperties().getProperty(GC_EMPLOYEES_KEY);
  return JSON.parse(raw || '{}');
}

/**
 * Build/refresh the employee roster from the last 30 days of transactions.
 * Employees are keyed by employeeId so duplicates are merged.
 * Run manually via the syncemployees action, or call from a time-based trigger.
 */
function syncEmployeeRoster_() {
  refreshStoreRegistry_();
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const range30 = {
    fromUTC: thirtyDaysAgo.toISOString(),
    toUTC:   new Date().toISOString(),
  };

  Logger.log('syncEmployeeRoster_: fetching 30-day transactions for all stores…');
  resetStoresUnavailable_();
  const byStore = fetchAllStoresTransactions_(range30);
  const unavailable = storesUnavailable_();
  const roster = Object.create(null);
  // The roster is replaced WHOLE, so a store we could not read must keep what it had. Rebuilding it
  // from an empty fetch would wipe that store's staff list until the next good sync.
  var previous = {};
  try { previous = JSON.parse(PropertiesService.getScriptProperties().getProperty(GC_EMPLOYEES_KEY) || '{}'); } catch (e) {}

  STORES.forEach(function(store) {
    if (Object.prototype.hasOwnProperty.call(unavailable, store.slug)) {
      roster[store.slug] = Object.prototype.hasOwnProperty.call(previous, store.slug) ? previous[store.slug] : [];
      Logger.log('syncEmployeeRoster_: ' + store.slug + ' unavailable (' + unavailable[store.slug] + ') — kept its previous roster');
      return;
    }
    const seen = Object.create(null);
    (byStore[store.slug] || []).forEach(function(tx) {
      const emp = txEmployee_(tx);
      const key = String(emp.id || emp.name);
      if (emp.name !== 'Unknown' && !seen[key]) {
        seen[key] = { id: emp.id, name: emp.name, initials: emp.initials };
      }
    });
    roster[store.slug] = Object.values(seen)
      .sort((a, b) => a.name.localeCompare(b.name));
  });

  PropertiesService.getScriptProperties().setProperty(GC_EMPLOYEES_KEY, JSON.stringify(roster));
  const counts = STORES.map(s => s.slug + ':' + (roster[s.slug] || []).length).join(', ');
  Logger.log('Roster saved — ' + counts);
  return { ok: true, counts: Object.fromEntries(STORES.map(s => [s.slug, (roster[s.slug] || []).length])) };
}

// ── Morning cache warm-up ─────────────────────────────────
// Runs via time-based trigger at 7:50am PT so the first kiosk
// viewer at open doesn't pay the cold-start Dutchie fetch penalty.
// Warms storetoday AND storeleaderboard so fetchKioskAll (which needs
// both) renders the heatmap instantly on first page view.
function warmAllKioskCaches_() {
  refreshStoreRegistry_();
  // Warm-instance guard: this trigger builds a cached aggregate that carries the budtender
  // discount rate, and the discount overrides now come from GX Core (readDiscConfig_).
  // Drop the per-execution memo so a warm instance cannot score against rules Crew has changed.
  resetDiscountMemos_();
  STORES.forEach(function(store) {
    try {
      getStoreToday(store, {});
      Logger.log('[warmup] storetoday ' + store.slug + ' cached');
    } catch(e) {
      Logger.log('[warmup] storetoday ' + store.slug + ' failed: ' + e.message);
    }
    try {
      getStoreLeaderboard(store, {});
      Logger.log('[warmup] storeleaderboard ' + store.slug + ' cached');
    } catch(e) {
      Logger.log('[warmup] storeleaderboard ' + store.slug + ' failed: ' + e.message);
    }
  });
}

// Run once from the GAS editor to install the daily 7:50am PT trigger.
// PT = UTC-8 (PST) / UTC-7 (PDT); trigger at UTC hour 15 covers both.
function installWarmupTrigger() {
  // Remove any existing warmup triggers
  ScriptApp.getProjectTriggers()
    .filter(function(t) { return t.getHandlerFunction() === 'warmAllKioskCaches_'; })
    .forEach(function(t) { ScriptApp.deleteTrigger(t); });

  // Install daily trigger at 14:00–15:00 UTC (7–8am PT covers PST+PDT)
  ScriptApp.newTrigger('warmAllKioskCaches_')
    .timeBased()
    .atHour(15)
    .everyDays(1)
    .create();

  Logger.log('[warmup] Trigger installed — fires daily at UTC 15:xx (~7:50am PT)');
}

// ── Remote kiosk refresh ─────────────────────────────────────────────────────
/* A kiosk is a screen bolted to a wall in another building. When it needs a reload — after a
 * deploy, after a wedged view, after a session that has to be re-established — there is nobody
 * standing next to it, and asking a budtender mid-shift to find a keyboard is not a plan.
 *
 * So the reload RIDES THE POLL THE KIOSK ALREADY MAKES. Every storetoday response carries a
 * refreshToken; the kiosk remembers the one it booted with and reloads itself when the value
 * changes. That choice is deliberate over a push channel: there is no connection to keep alive, no
 * new failure mode on the kiosk's critical path, and a screen that was asleep, offline, or mid-
 * outage picks the change up on its next successful poll instead of having missed the only
 * announcement. Latency is one poll — about a minute — which is the right trade for a wall display.
 *
 * Scoped per store with 'all' as a wildcard, because "reload River" and "reload everything, I just
 * shipped" are different asks and the second should not cost six calls.
 */
var GC_KIOSK_REFRESH_KEY = 'GC_KIOSK_REFRESH';

function kioskRefreshMap_() {
  try { return JSON.parse(getProps_().getProperty(GC_KIOSK_REFRESH_KEY) || '{}'); }
  catch (e) { return {}; }
}

/** The token one store's kiosk compares against: the all-stores stamp AND its own, so bumping
 *  either reloads it. Per-store rather than global so a slideshow rotating six stores doesn't read
 *  each new store's differing token as "someone asked for a refresh" and reload on every slide. */
function kioskRefreshToken_(slug) {
  var m = kioskRefreshMap_();
  return String(m.all || '0') + ':' + String(m[String(slug || '')] || '0');
}

/* Clear ONE store's 55-second response caches, on behalf of somebody standing in front of the
 * screen. This is the floor's version of the remote reload above, and it is deliberately a
 * different, weaker thing:
 *
 *   kioskrefresh  reloads every screen showing a store, and is owner/director only.
 *   kioskbust     drops one store's cached response so the NEXT read is fresh. It reloads nobody
 *                 else's screen and changes no data.
 *
 * WHY IT IS NOT IN GX_WRITE_ACTIONS. It writes nothing — it forgets. Listing it there would make it
 * fail closed when GX Core is unreachable, and "GX Core is unreachable" is one of the situations
 * where a budtender is standing at a wrong-looking board wanting to refresh it. A gate that fails
 * exactly when the tool is needed is not a gate, it is a trap.
 *
 * requireStore_ still applies at the route, so a store manager can only bust their own store.
 *
 * The cooldown is not about abuse, it is about a WEDGED KIOSK. If a screen ever ends up reloading in
 * a loop, without this each cycle would drop the cache and force a fresh Dutchie fetch — turning one
 * broken screen into sustained load on the API that is very possibly the thing already failing. */
function bustKioskCache_(slug) {
  var cache = CacheService.getScriptCache();
  var guard = 'kioskbust:' + slug;
  if (cache.get(guard)) {
    return { ok: true, store: slug, cleared: false,
             note: 'Already refreshed a moment ago — reloading against that.' };
  }
  cache.put(guard, '1', 10);   // one real bust per store per 10s
  try {
    // The trophies cache for ten minutes now (see STORE_BADGES_TTL_S). Leaving it out would make
    // "Refresh now" a button that half works: a board whose trophy row looks wrong would keep
    // looking wrong for up to ten minutes after somebody pressed the thing that exists to fix it.
    cache.removeAll(['storeToday:' + slug, 'storeLB:' + slug, 'storeBadges:' + slug + ':week']);
  } catch (e) {
    Logger.log('[kioskbust] ' + slug + ' failed: ' + e);
    return { ok: false, error: 'Could not clear the cache: ' + (e && e.message || e) };
  }
  Logger.log('[kioskbust] ' + slug + ' cleared by request');
  return { ok: true, store: slug, cleared: true, note: 'Next read comes fresh from Dutchie.' };
}

function bumpKioskRefresh_(slug) {
  var target = String(slug || 'all').trim().toLowerCase() || 'all';
  if (target !== 'all' && !STORES.some(function (s) { return s.slug === target; })) {
    return { ok: false, error: 'unknown store: ' + target + ' — use a slug (' +
             STORES.map(function (s) { return s.slug; }).join(', ') + ') or "all"' };
  }

  var m = kioskRefreshMap_();
  m[target] = Date.now();
  getProps_().setProperty(GC_KIOSK_REFRESH_KEY, JSON.stringify(m));

  // Drop the 55-second response caches too. Without this the reloaded page can be served the same
  // cached payload it was already showing, which makes a refresh that "worked" look like it did
  // nothing — the exact failure that sends someone driving to the store anyway.
  var busted = [];
  try {
    var cache = CacheService.getScriptCache();
    var slugs = target === 'all' ? STORES.map(function (s) { return s.slug; }) : [target];
    busted = slugs.slice();
    cache.removeAll(slugs.map(function (s) { return 'storeToday:' + s; })
             .concat(slugs.map(function (s) { return 'storeLB:' + s; }))
             .concat(slugs.map(function (s) { return 'storeBadges:' + s + ':week'; })));
  } catch (e) { Logger.log('[kioskrefresh] cache bust failed: ' + e); }

  return {
    ok: true,
    target: target,
    caches_cleared: busted,
    token: target === 'all' ? null : kioskRefreshToken_(target),
    note: 'Kiosks reload on their next poll — within about a minute. A screen that is offline ' +
          'right now picks it up when it reconnects.',
  };
}

// ── Bug reporter ─────────────────────────────────────────────
/* THIS APP NO LONGER EMAILS A FILED BUG. GX Core does. This sends only when NOBODY WAS TOLD — either
 * the report never reached the board, or it reached it and Core's email did not leave.
 *
 * The history is worth keeping, because the shape of it is why the fallback survives. One click of
 * "Submit" can run this function three times: Google's /exec second hop sometimes refuses the content
 * key it just issued and 302s the caller back, re-running doGet from the top; GX Core measured a
 * five-redirect chain that was three complete executions of one request, and the client's own onerror
 * retry lands the same way. Neither the browser nor the reporter can see it happen. GX Core has always
 * defended the bug ROW against this (gxIngestBug's three-minute merge), which is exactly why a report
 * Mike filed once showed up once on the board and three times in Sky's inbox on 2026-09-09 — the email
 * was the only step in the chain with no equivalent guard.
 *
 * v1.761 fixed that here, by reading gxIngestBug's `deduped` answer. GX Core v310 then moved the send
 * itself into gxIngestBug, below the de-dupe, so the guard exists once instead of once per spoke.
 * Keeping BOTH sends would have been a new regression — two emails per bug — so this one narrowed to
 * the cases Core cannot cover. That is why it is not simply deleted.
 *
 * THERE ARE TWO SUCH CASES, and the second is why this function reads the return value at all.
 *
 *   NOT FILED — Core unreachable (the call threw), or Core refused the report (`ok:false`, e.g. an
 *   empty one). Nothing is on the board and this email is the only evidence anyone reported anything.
 *
 *   FILED BUT UNANNOUNCED — the row is down and Core's send died anyway. gxIngestBug swallows a mail
 *   failure on purpose, because a report that reached the sheet has succeeded and mail must never be
 *   what stops it. So it returns ok, and until GX Core v312 said nothing further: the live failure
 *   mode was a bug filed, nobody told, and NOTHING recording that fact — not the inbox, not the row.
 *   The absence of an email is not an event anyone observes. v312 added `mailed` / `mail_error` /
 *   `mail_skipped` so a spoke can tell the three apart, and reading them is the whole reason this app
 *   is pinned to v315. Absent, not empty, when they do not apply — read with truthiness, like `deduped`.
 *
 *   `mail_skipped` is the one that reads as fine and is not: cfg.bugWatchEmail off plus a reporter with
 *   no address on file means nothing failed and nobody was mailed. It is still a silent report.
 *
 *   IT CANNOT HAPPEN TODAY, AND THE BRANCH STAYS ANYWAY. gxBugWatchEmail_ returns a hardcoded default
 *   for an EMPTY key and '' only for the literal string 'off' — unset is not off — so there is always
 *   a recipient and Core's skip is unreachable. Established by the SPIFF session 2026-09-09, which
 *   read the live key rather than assuming; re-checked here the same day (value:null). Setting that
 *   one key to 'off' makes the branch live overnight, from a config change nobody would connect to
 *   bug mail, and a branch deleted as dead is the one nobody re-adds. `?action=bugmailhealth`
 *   answers it for the RUNNING deployment rather than from this comment.
 *
 *   THE REPORTER'S RECEIPT IS FINE, checked rather than assumed the same day. Core sends to the
 *   reporter and cc's the watch address, resolving the reporter's id against the shared `users` tab
 *   — so an unresolvable id would silently downgrade every filing to "Sky only". Of the 76 staff
 *   rows in GX Core, 58 have no verified address; but all 17 who hold a `user_id` do, and holding
 *   one is what it takes to sign in and file at all. The scary-looking number is people who cannot
 *   reach the reporter in the first place. This app sends the session's login key as `reporter`
 *   (index.html ~12300), which is exactly that slug.
 *
 * A DEDUPED REPEAT CARRIES NO MAIL FIELDS AT ALL — gxIngestBug returns at `priorBug` above its send —
 * so the redirect chain that started all of this cannot trip the new notice. That is a property of
 * Core's early return, not of anything here, which is why the test pins it.
 *
 * WHICH MAKES THE RULE: GATE ON THE PRESENCE OF `mail_error` / `mail_skipped`, NEVER ON THE ABSENCE
 * OF `mailed`. The two read as equivalent and are opposites. Because a deduped repeat carries no mail
 * field, `if (!res.mailed)` fires on EVERY repeat — every retry, every redirect chain — which is the
 * three-emails-per-bug bug restored through the fix for it. Core's early return is what makes absence
 * UNSAFE to read, not what makes it safe. A presence check is silent on a repeat by construction and
 * needs no second guard here; adding one would be unreachable code that looks load-bearing.
 * WRITTEN DOWN BECAUSE THE PROSE FAILED WHERE THE CODE DID NOT. This file has always gated on
 * presence (`.mailed` appears nowhere in it), but the note this session sent to five other apps on
 * 2026-09-09 stated the rule backwards, and two of them had not built yet. The sales session caught
 * it by measuring rather than arguing: mutating its shipped source to add
 * `|| (!r.mailed && 'no mail reported')` failed 3 of 44 assertions, including a lone deduped repeat
 * and a mailed → deduped → deduped chain. Corrections filed to all six apps.
 *
 * WHETHER THIS EMAIL CAN SUCCEED WHERE CORE'S FAILED is not guaranteed, and the honest answer shapes
 * what it is for. A library call runs in the CALLING project, so gxIngestBug's MailApp.sendEmail was
 * billed to the same allowance this send draws on — an exhausted quota refuses both. What it does
 * cover is everything else: a bad or missing recipient (all of `mail_skipped`), a transient send
 * failure, a Core-side config problem. When it cannot get through either, Core's own console.error
 * already logged into this app's Cloud project, which is the trace of last resort.
 *
 * THAT ALLOWANCE IS THE ACCOUNT'S, NOT THIS APP'S, and it is wider than it looks — corrected
 * 2026-09-09 by core-admin, which had told every spoke the opposite. Apps Script meters MailApp per
 * USER ACCOUNT per day and all seven GX engines deploy as the same owner, so ONE daily allowance
 * covers the whole suite: Crew's Monday digest, SPIFF's payout mail and this notice compete for it.
 * The practical consequence is that "our app barely mails, so quota is not our failure mode" is
 * false reasoning here. `?action=bugmailhealth` reads the shared figure.
 *
 * bugMailOnce_ stays and is now load-bearing for a different reason. On the success path Core owns the
 * de-dupe; on THESE paths there may be no `deduped` answer to read — the call threw, or two concurrent
 * filings each got a row (Core's ingest lock fails open, by design). Without the mark, a redirect chain
 * would send three copies of the very email that exists because nobody was told once. It may never
 * swallow a first report: every failure inside it falls through to sending.
 *
 * THE TWO NOTICES MARK SEPARATE KEYS. They say opposite things — one asks Sky to re-file a report that
 * is not on the board, the other points him at a row that is — so a shared mark would let the first
 * suppress the second and leave him acting on the wrong instruction.
 */
function handleBugReport_(b) {
  const ts = new Date();

  // Central bug log, and — since GX Core v310 — the thing that emails about it. A normal filing ends
  // here: the row is written, Core mails once, and this function sends nothing.
  var res = null, why = '';
  try {
    res = GXCore.gxIngestBug('performance', b.reporter, {
      title: b.title, priority: b.priority, store: b.appStore, appVer: b.appVer,
      /* EVERYTHING THE REPORT CARRIED, not just the title and description. This used to forward five
         fields and drop the rest one line short of the board:
           · `detail` — where gx-bugreport writes "[a screenshot was attached but could not be
             uploaded: …]". GX Core reads detail before desc, so both are joined into it.
           · `context` — the page snapshot, including the JS errors thrown before submit, which is
             the most useful field on a report that says "it didn't go through".
           · the screenshot — a Drive url if one was uploaded elsewhere, or the image itself when it
             arrives through doPost below; gxIngestBug stores it either way.
         Found 2026-09-15: 28 Leaderboard reports on the board and not one had a screenshot. */
      desc: b.desc, detail: [b.desc, b.detail].filter(function (x) { return x; }).join('\n\n'),
      context: b.context || '',
      screenshot_url: b.screenshot_url || '',
      screenshot: b.screenshot || '', screenshot_name: b.screenshot_name || '', screenshot_type: b.screenshot_type || ''
    }) || {};
    /* A REFUSAL IS NOT A FILING. gxIngestBug returns {ok:false, error} without throwing when it will
       not take a report — an empty one, a missing app key. Treating any non-throw as success (which
       this did) meant such a report reached no board and produced no email either: the exact silent
       loss the fallback exists to prevent, just through the door nobody was watching. */
    if (res.ok === false) why = 'GX Core refused the report: ' + (res.error || 'no reason given');
  } catch (e) {
    why = 'GX Core could not be reached: ' + String((e && e.message) || e);
  }

  // Nothing on the board. This email is now the ONLY record that someone reported a problem, so it says
  // so in as many words: a fallback that reads like an ordinary notification is a report quietly lost.
  if (why && bugMailOnce_(b, 'unfiled')) {
    bugNotify_({
      subject: '⚠️ UNFILED Leaderboard bug [' + (b.priority || 'medium') + ']: ' + b.title,
      lead: [
        'THIS REPORT IS NOT ON THE BUG BOARD. ' + why + ',',
        'so nothing was recorded and this email is the only copy. Please re-file it from the',
        'Command Center cockpit — the reporter believes it went through.',
      ],
      b: b, ts: ts,
    });
    return { ok: true };
  }

  /* THE ROW IS DOWN AND NOBODY WAS TOLD. Core swallows its own mail failure on purpose (a filed report
     has succeeded), so nothing else anywhere will mention this. Unlike the case above the report is
     safe — what is lost is the notification, including the receipt the REPORTER was supposed to get,
     so this email has to correct the opposite instinct: do not re-file it, go and look at it. */
  var mailWhy = res && (res.mail_error || res.mail_skipped);
  if (mailWhy && bugMailOnce_(b, 'unannounced')) {
    bugNotify_({
      subject: '🔕 UNANNOUNCED Leaderboard bug [' + (b.priority || 'medium') + ']: ' + b.title,
      lead: [
        'THIS REPORT IS ON THE BUG BOARD — do NOT re-file it — but GX Core could not email anyone',
        'about it, so this notice is standing in. The reporter got no receipt either.',
        '',
        'Bug id   : ' + String(res.id || '(none returned)'),
        'Mail    ' + (res.mail_error ? ' failed  : ' : ' skipped : ') + mailWhy,
      ],
      b: b, ts: ts,
    });
  }

  return { ok: true };
}

/* The body both notices share. Same fields, same order, in one place — the two differ only in the
   paragraph at the top that says which failure this was and what to do about it. Wrapped and non-fatal
   for the reason every send in this file is: mail is the enhancement, the report is the thing. */
function bugNotify_(o) {
  try {
    sendMail_({
      to:      'sky@greencrosscanna.com',
      subject: o.subject,
      body: o.lead.concat([
        '',
        'Reporter : ' + (o.b.reporter || ''),
        'Priority : ' + (o.b.priority || 'medium'),
        'Store    : ' + (o.b.appStore || ''),
        'Role     : ' + (o.b.appRole  || ''),
        'Version  : ' + (o.b.appVer   || ''),
        'Route    : ' + (o.b.appRoute || ''),
        'Time     : ' + Utilities.formatDate(o.ts, STORE_TZ, 'M/d/yy h:mm a'),
        '',
        o.b.desc || '(no details provided)',
      ]).join('\n'),
    });
  } catch (mailErr) { /* non-fatal */ }
}

/* True the FIRST time a given report asks to be emailed AS `kind`, false for a repeat inside three
 * minutes. The window matches GX Core's own bug dedupe so the email and the board agree on what "the
 * same report" means; a fourth minute is a person filing again because nothing happened, which should
 * mail. The lock makes check-and-set atomic — a redirect chain can re-enter fast enough for three
 * executions to read an empty cache at once, and three simultaneous misses is exactly the bug fixed.
 * `kind` NAMESPACES THE MARK, because the two notices carry contradictory instructions ("re-file this"
 * vs "do not re-file this"). One report can legitimately raise both — a submit that never reaches Core,
 * then a retry that files and cannot mail — and collapsing them onto one key would silently drop
 * whichever came second, leaving the earlier, now-wrong instruction standing as the only word on it.
 * FAILS OPEN on purpose: a cache or lock that is unavailable must never be the reason a bug report
 * goes unread. Better a duplicate email than a silent one. */
function bugMailOnce_(b, kind) {
  var lock = null;
  try {
    const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5,
      String(b.reporter || '') + '\u0000' + String(b.title || '') + '\u0000' + String(b.desc || ''),
      Utilities.Charset.UTF_8);
    const key = 'bugmail:' + (kind || 'unfiled') + ':' + Utilities.base64EncodeWebSafe(digest);
    lock = LockService.getScriptLock();
    try { lock.waitLock(5000); } catch (e) { lock = null; }   // busy → fall through and send
    const cache = CacheService.getScriptCache();
    if (cache.get(key)) return false;
    cache.put(key, '1', 180);   // seconds; 3 min, same window as gxIngestBug's dedupe
    return true;
  } catch (e) {
    return true;
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (e) {} }
  }
}

// (Deploy version-recording moved to GX Core's central `action=deploy_version` endpoint —
//  deploy.sh posts straight to it, so this app no longer needs a local record action. Bug
//  forwarding via GXCore.gxIngestBug is unchanged.)

// ── Store registry (incl. colors) from GX Core — the single source ───────────
// Cached ~15 min (colors change rarely). The frontend applies these over its hardcoded
// GC.STORES fallback, so a Command Center color edit propagates without an app deploy.
function getGxStores_() {
  try {
    const cache = CacheService.getScriptCache();
    const hit = cache.get('GC_GXSTORES_v3')   /* v3: rows carry is_dc + app_name */;
    if (hit) return JSON.parse(hit);
    const rows = GXCore.getStores() || [];
    /* app_slug IS RESOLVED HERE, not in the browser.
     *
     * The frontend used to match these rows to its own store table by lowercasing display_name,
     * so renaming a store in the Command Center silently stopped that store's color tracking the
     * registry — it kept whatever color was compiled into the page, with no error anywhere.
     *
     * The engine already owns this translation and every other consumer goes through it, so the
     * fix is to SEND the key rather than have the client re-derive it. Doing it the other way —
     * teaching the client the id→slug mapping — would put that mapping in a second place, and a
     * mapping in two places is the thing this app has already been bitten by (see the transposed
     * Dutchie labels above STORES). Empty when Core knows a store this app does not; the client
     * warns rather than guessing.
     *
     * BUILT FROM STORES INLINE, deliberately NOT via gxStoreIdToAppSlug_ — that function calls
     * THIS one for its own fallback pass, so calling it here would recurse until the stack blew
     * on the first cold cache. It is also the wrong source for this field even if it were safe:
     * its fallback derives a slug from the display name, which is exactly the guess this change
     * exists to stop shipping to the browser. Only explicit pairs belong on the wire. */
    const id2slug = Object.create(null);
    STORES.forEach(function (st) {
      if (st.storeId && st.slug) id2slug[String(st.storeId)] = String(st.slug);
    });
    const stores = rows.map(function(s) {
      return {
        store_id:     String(s.store_id || ''),
        app_slug:     String(id2slug[String(s.store_id || '')] || ''),
        display_name: String(s.display_name || ''),
        dutchie_name: String(s.dutchie_name || ''),
        color:        String(s.color || ''),
        sort_order:   String(s.sort_order || ''),
        // Informational only. The page must NOT skip on it: River Rd is a store and the DC. Whether a
        // row is on the board is decided here, by app_slug being set, and nowhere else.
        is_dc:        storeTextTruthy_(s.is_dc),
        // Name as it shows on THIS board. A store added in the Command Center has no entry in the
        // page's compiled-in table, so the page builds one from this row.
        app_name:     String((STORES.filter(function (st) { return st.slug === id2slug[String(s.store_id || '')]; })[0] || {}).name || s.display_name || ''),
      };
    });
    const out = { ok: true, stores: stores };
    cache.put('GC_GXSTORES_v3', JSON.stringify(out), 300);   // 5 min — matches the Sky wall's color poll
    return out;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), stores: [] };
  }
}

// Map GX Core store_id → this app's slug (= display_name lowercased). The sales cache keys rows by
// GX store_id (bend, hillsboro, …); the app uses display-name slugs (century, baseline, …).
function gxStoreIdToAppSlug_() {
  const map = Object.create(null);

  /* THE EXPLICIT PAIRS FIRST — see coreStoreId_ for the full argument. Deriving the app slug by
     lowercasing Core's DISPLAY NAME works only until somebody renames a store in the Command
     Center, at which point that store silently stops resolving and everything keyed on it misses
     with no error. STORES.storeId is the literal answer and a rename cannot touch it. */
  STORES.forEach(function (s) {
    if (s.storeId && s.slug) map[String(s.storeId)] = String(s.slug);
  });

  /* The registry pass stays, and runs SECOND so it can never overwrite an explicit pair. It is
     what places a store that exists in Core but is not in the table yet — the seventh-store case. */
  try {
    const g = getGxStores_();
    ((g && g.stores) || []).forEach(function(s) {
      const slug = String(s.display_name || '').trim().toLowerCase();
      if (s.store_id && slug && !map[String(s.store_id)]) map[String(s.store_id)] = slug;
    });
  } catch (e) {}
  return map;
}

/* ─── SETTLED DAILY SALES: GX Core's Sheets cache, or gx-api behind a switch (2026-12-09) ──────────
 *
 * Every read of settled per-store daily sales goes through settledSalesRows_. Never call
 * GXCore.getSalesDaily anywhere else; tests/gx_api_settled_test.js fails if one appears.
 *
 *   SALES_DATA_SOURCE unset or 'sheets'   GXCore.getSalesDaily (GX Core's Sheets cache), as always
 *   SALES_DATA_SOURCE = 'api'             gx-api (hub api/, Cloudflare), falling back on ANY doubt
 *
 * Same switch name, same rules and same route as Sales' settledSalesRows_ (greencross-sales/
 * dutchie_proxy.gs), which switched on first. Flip with ?action=datasource&set=api|sheets&secret=…
 * — no deploy, so the rollback is one call. The property is this script's own, not Sales'.
 *
 * gx-api's answer is used only when it is a 200, says ok, and has a row for EVERY day asked about,
 * for EVERY store. A short answer, a failure, an odd row or one store out of six going wrong sends
 * the WHOLE call to GX Core. A partial month here would not error — it would read as a bad pay
 * period on the kiosk and in the goal history, which is the worst way for this to fail.
 *
 * '' (all stores) fans out one request per store in ONE UrlFetchApp.fetchAll, over STORES — the
 * live list refreshStoreRegistry_ builds from GX Core's registry each execution. When that list is
 * only the compiled-in six (registry never answered in this execution), the api is not asked at all:
 * there is no trusted list to check completeness against, and the Sheets read needs none.
 *
 * gx-api rows carry `store` = GX Core store_id, the same key GXCore.getSalesDaily rows carry and the
 * one gxStoreIdToAppSlug_ maps from. A row naming any other store fails the whole call.
 * ─────────────────────────────────────────────────────────────────────────────────────────────── */
var GX_API_ = 'https://gx-api.greencross.workers.dev';
var SALES_DATA_SOURCE_PROP_ = 'SALES_DATA_SOURCE';
var SALES_DATA_SOURCES_ = ['sheets', 'api'];
var GX_API_MAX_RANGE_DAYS_ = 400;   // gx-api refuses longer ranges with a 400; don't spend the fetch

function salesDataSource_() {
  var v = '';
  try { v = String(PropertiesService.getScriptProperties().getProperty(SALES_DATA_SOURCE_PROP_) || '').trim().toLowerCase(); }
  catch (e) { v = ''; }   // an unreadable switch is the safe default, never a failed read
  return v === 'api' ? 'api' : 'sheets';   // anything unrecognized is the safe default
}

/** Every YYYY-MM-DD from `from` to `to` inclusive (calendar arithmetic, no time zone involved). */
function datesInclusive_(from, to) {
  var re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(String(from)) || !re.test(String(to)) || from > to) return [];
  var a = from.split('-').map(Number), b = to.split('-').map(Number);
  var start = Date.UTC(a[0], a[1] - 1, a[2]), end = Date.UTC(b[0], b[1] - 1, b[2]);
  var out = [];
  var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
  for (var t = start; t <= end; t += 86400000) {
    var d = new Date(t);   // a UTC midnight built from the date's own parts: read it back in UTC, no zone
    out.push(d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()));
  }
  return out;
}

/** The Sheets path. The ONLY GXCore.getSalesDaily call in this app. */
function coreSalesDaily_(store, from, to) {
  return GXCore.getSalesDaily(store, from, to) || [];
}

/** Why the most recent apiSalesDaily_ call returned null ('' when it answered). */
var _settledApiWhy_ = '';

/** gx-api's rows for `store` ('' = every store on the live list), or null on ANY doubt (reason in _settledApiWhy_). */
function apiSalesDaily_(store, from, to) {
  _settledApiWhy_ = '';
  var days = datesInclusive_(from, to);
  if (!days.length || days.length > GX_API_MAX_RANGE_DAYS_) { _settledApiWhy_ = 'bad range'; return null; }

  var ids;
  if (store) {
    var hit = STORES.filter(function (s) { return s.storeId === store || s.slug === store; })[0];
    if (!hit) { _settledApiWhy_ = 'unknown store'; return null; }   // cannot pin to one store_id: no completeness check
    ids = [hit.storeId];
  } else {
    if (_storeRegistrySource_ === 'known') { _settledApiWhy_ = 'no store list from Core'; return null; }
    ids = STORES.map(function (s) { return String(s.storeId || ''); });
    if (!ids.length || ids.some(function (id) { return !id; })) { _settledApiWhy_ = 'store list incomplete'; return null; }
  }

  var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) { _settledApiWhy_ = 'no GX_DEPLOY_SECRET'; return null; }
  var reqs = ids.map(function (id) {
    return {
      url: GX_API_ + '/v1/sales/daily?store=' + encodeURIComponent(id)
         + '&from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to),
      headers: { 'x-gx-secret': secret },        // never in the URL
      muteHttpExceptions: true,
    };
  });

  var resps;
  try { resps = UrlFetchApp.fetchAll(reqs); }
  catch (e) { Logger.log('[salesDaily] gx-api fetch failed, using GX Core: ' + scrubSecrets_((e && e.message) || e)); _settledApiWhy_ = 'fetch failed'; return null; }
  if (!resps || resps.length !== ids.length) { _settledApiWhy_ = 'missing responses'; return null; }

  var out = [];
  for (var i = 0; i < ids.length; i++) {
    var why = apiStoreRowsProblem_(resps[i], ids[i], days);
    if (why) { Logger.log('[salesDaily] gx-api ' + ids[i] + ' ' + from + '..' + to + ': ' + why + ' — using GX Core'); _settledApiWhy_ = ids[i] + ': ' + why; return null; }
    out = out.concat(JSON.parse(resps[i].getContentText()).rows);
  }
  return out;
}

/** '' when one store's gx-api answer is complete and usable; otherwise why not. */
function apiStoreRowsProblem_(resp, id, days) {
  var code;
  try { code = resp.getResponseCode(); } catch (e) { return 'no response'; }
  if (code !== 200) return 'http_' + code;
  var body;
  try { body = JSON.parse(resp.getContentText() || 'null'); } catch (e) { return 'unparseable'; }
  if (!body || body.ok !== true || !Array.isArray(body.rows)) return 'not ok';
  var want = Object.create(null);
  days.forEach(function (d) { want[d] = true; });
  var seen = Object.create(null), n = 0;
  for (var j = 0; j < body.rows.length; j++) {
    var r = body.rows[j];
    if (!r || String(r.store) !== id) return 'row for another store';
    var d = String(r.date);
    if (!want[d]) return 'row outside the range';
    if (!seen[d]) { seen[d] = true; n++; }
  }
  if (n < days.length) return 'short: ' + n + ' of ' + days.length + ' days';
  return '';
}

/** Which source answered the most recent settledSalesRows_ call this execution: 'gx-api' | 'gxcore'. */
var _settledSalesLastSource_ = '';

/** Which source answered the most recent settled read, kept 6 h across executions so the datasource
 *  route can say whether the switch is actually biting — standings only recompute on a manager view,
 *  but goals and every other caller record here too. gx-api and the Sheets cache are penny-identical,
 *  so the NUMBERS cannot show a fallback that has become permanent; this can.
 *  Best effort: a cache failure must never fail the read it describes. */
var SETTLED_LAST_KEY_ = 'gx_settled_last_v1';
function recordSettledSource_(source, store, from, to, why) {
  try {
    CacheService.getScriptCache().put(SETTLED_LAST_KEY_, JSON.stringify({
      source: source, store: String(store || ''), from: from, to: to, why: why || '',
      at: new Date().toISOString(),   // an instant, not a calendar day: UTC is right here
    }), 21600);
  } catch (e) { /* best effort */ }
}
function lastSettledSource_() {
  try { return JSON.parse(CacheService.getScriptCache().get(SETTLED_LAST_KEY_) || 'null'); }
  catch (e) { return null; }
}

/** Settled daily sales rows, GXCore.getSalesDaily's shape. `store` '' = all stores. */
function settledSalesRows_(store, from, to) {
  _settledSalesLastSource_ = '';
  var why = 'switch off';
  if (salesDataSource_() === 'api') {
    var rows = null;
    try { rows = apiSalesDaily_(store, from, to); why = _settledApiWhy_; } catch (e) { rows = null; why = 'threw'; }
    if (rows) { _settledSalesLastSource_ = 'gx-api'; recordSettledSource_('gx-api', store, from, to, ''); return rows; }
  }
  var core = coreSalesDaily_(store, from, to);
  _settledSalesLastSource_ = 'gxcore';
  recordSettledSource_('gxcore', store, from, to, why);
  return core;
}

/**
 * Run ONCE from the Apps Script editor (select reauthMail → Run) to re-grant the
 * send-email scope after a manifest change. Zero args so it runs directly, and it
 * reaches MailApp through sendMail_ — so running it triggers the "Authorization
 * required" consent for script.send_mail. Approve it, and you'll receive the
 * confirmation email. After that, bug-report emails work again (verify with
 * ?action=bugpipetest).
 *
 * Its three strings are literals with no caught error and no URL in them, so this send could have
 * carried a `@gx-exit-ok` marker instead. It goes through sendMail_ anyway: a marker is a promise
 * about what a body contains today, and the next person to add a variable here would have to notice
 * the marker and remove it. One exit needs no promise.
 */
function reauthMail() {
  sendMail_({
    to:      'sky@greencrosscanna.com',
    subject: '✅ Leaderboard re-auth test',
    body:    'If you received this, the send-email scope is restored — bug-report emails will work again.',
  });
  return 'sent';
}

/**
 * Run ONCE from the Apps Script editor (select deleteDeploySecretProp → Run) to remove the
 * now-orphaned GC_DEPLOY_SECRET Script Property. It's dead data — deploy version-recording
 * moved to GX Core's central endpoint, so nothing here reads it anymore. The editor's Script
 * Properties panel is read-only once a project has >50 props, so this must be done in code.
 * Check the execution log for confirmation. Safe to delete this function afterward.
 */
function deleteDeploySecretProp() {
  const props = PropertiesService.getScriptProperties();
  const had = props.getProperty('GC_DEPLOY_SECRET') != null;
  props.deleteProperty('GC_DEPLOY_SECRET');
  const msg = 'GC_DEPLOY_SECRET ' + (had ? 'deleted.' : 'was not set (nothing to delete).');
  Logger.log(msg);
  return msg;
}

// ============================================================
// SETTINGS ENDPOINTS
// ============================================================

// Job titles for management users — keyed by username (login name)
const MANAGEMENT_JOB_TITLES = {
  'sky':   'President',
  'mike':  'Director of Retail',
  'shawn': 'Director of Internal Operations',
  'tawny': 'Inventory Manager',
};

/**
 * Returns director/owner users as employee-like objects for the Management section.
 * Derived from GX Core's Leaderboard roster (lbRosterList_) -- the directors granted access there.
 */
function getManagementEmployees_() {
  var mgmt = [];
  lbRosterList_().forEach(function(u) {
    var username = u.user;
    if (u.role === 'director' || u.role === 'owner') {
      var key = nameToKey_(u.displayName || username);
      mgmt.push({
        key:       key,
        name:      u.displayName || username,
        initials:  u.initials || username.slice(0, 2).toUpperCase(),
        section:   'management',
        roleLabel: 'Admin',
        jobTitle:  own_(MANAGEMENT_JOB_TITLES, username) || '',
      });
    }
  });
  return mgmt.sort(function(a, b) { return a.name.localeCompare(b.name); });
}

function getSettings_(params) {
  var nicknames = getNicknames_();
  var roster    = getEmployeeRoster_();

  // Load both goal sets (lazy, cached for PP)
  var rollingGoals   = {};
  var yoyGoals       = {};
  var rollingComputedAt = null;
  var yoyComputedAt     = null;
  var yoyFrom = null, yoyTo = null;
  var reportFrom = null, reportTo = null;
  var props = getProps_();
  try {
    rollingGoals = getOrComputeGoals_();
    var rMeta = {};
    try { rMeta = JSON.parse(props.getProperty(GC_GOALS_CACHE_KEY) || '{}'); } catch(e) {}
    rollingComputedAt = rMeta.computedAt || null;
    reportFrom        = rMeta.reportFrom  || null;
    reportTo          = rMeta.reportTo    || null;
  } catch(e) { Logger.log('getSettings_: rolling load failed: ' + e.message); }

  try {
    yoyGoals = getOrComputeYoYGoals_();
    var yMeta = {};
    try { yMeta = JSON.parse(props.getProperty(GC_YOY_GOALS_KEY) || '{}'); } catch(e) {}
    yoyComputedAt = yMeta.computedAt || null;
    yoyFrom       = yMeta.yoyFrom    || null;
    yoyTo         = yMeta.yoyTo      || null;
  } catch(e) { Logger.log('getSettings_: yoy load failed: ' + e.message); }

  var DOW_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  // Flatten roster
  var empMap = Object.create(null);
  STORES.forEach(function(store) {
    (roster[store.slug] || []).forEach(function(emp) {
      var key = nameToKey_(emp.name);
      if (!empMap[key] && emp.name && emp.name !== 'Unknown') {
        // dutchieId is carried through deliberately: it is the join to GX Core's employee roster.
        // Joining on names is what silently orphans a person the moment Crew renames them.
        empMap[key] = { key: key, name: emp.name, store: store.name, dutchieId: String(emp.id || '') };
      }
    });
  });
  var employees = Object.values(empMap).sort(function(a, b) {
    return a.name.localeCompare(b.name);
  });

  var pt = ptNow_();

  function buildGoalRow(g, gRolling) {
    var monthly = g.dowAvg
      ? computeAccurateMonthly_(g.dowAvg, pt.year, pt.month)
      : (g.monthly || 0);
    // delta vs rolling PP (only meaningful for YoY rows)
    var delta = (gRolling && gRolling.ppGoal && g.ppGoal)
      ? g.ppGoal - gRolling.ppGoal : null;
    return {
      ppGoal:  g.ppGoal  || 0,
      monthly: monthly,
      ppStart: g.ppStart || null,
      ppEnd:   g.ppEnd   || null,
      dowAvg:  g.dowAvg  || {},
      delta:   delta,
    };
  }

  var allEmployees = employees.concat(getManagementEmployees_());
  var excluded = Array.from(getExcluded_());
  return {
    ok:               true,
    stretch:          getStretchMultiplier_(),
    discountTarget:   getDiscountTargetDec_(),   // decimal, e.g. 0.015 (drives incentive + leaderboard color)
    rollingComputedAt: rollingComputedAt,
    yoyComputedAt:    yoyComputedAt,
    reportFrom:       reportFrom,
    reportTo:         reportTo,
    yoyFrom:          yoyFrom,
    yoyTo:            yoyTo,
    dowLabels:        DOW_LABELS,
    goals:            STORES.map(function(s) {
      var gr       = rollingGoals[s.slug] || {};
      var gy       = yoyGoals[s.slug]    || {};
      var stretch  = getStretchMultiplier_();
      var manuals  = getManualPPGoals_();
      var manualPP = manuals[s.slug] ? parseFloat(manuals[s.slug]) : null;
      // Always use max(rolling, yoy) as the computed base
      var rPP = gr.ppGoal || 0;
      var yPP = gy.ppGoal || 0;
      var computedActivePP = Math.max(rPP, yPP);
      // Treat saved manual as auto-derived only if it matches max(R,Y)×stretch
      // within 1% — i.e. the user saved the computed value rather than a true override.
      var expectedPP = computedActivePP * (1 + stretch);
      var isStretchDerived = !!(manualPP && manualPP > 0 && expectedPP > 0 &&
        Math.abs(manualPP - expectedPP) / expectedPP < 0.01);
      var effectivePP = (manualPP && manualPP > 0 && !isStretchDerived)
        ? manualPP
        : Math.round(computedActivePP * (1 + stretch));
      var hasManual = !!(manualPP && manualPP > 0 && !isStretchDerived);
      var src = (yPP > rPP) ? 'yoy' : 'rolling'; // for activeSource label only
      return {
        slug:         s.slug,
        name:         s.name,
        rolling:      buildGoalRow(gr, null),
        yoy:          buildGoalRow(gy, gr),
        active:       buildGoalRow(src === 'yoy' ? gy : gr, null),
        activeSource: src,
        effectivePP:  effectivePP,
        hasManual:    hasManual,
      };
    }),
    nicknames:        nicknames,
    employees:        allEmployees,
    excluded:         excluded,
    manualGoals:      getManualPPGoals_(),
    avatarConfigs:    resolveAvatarConfigs_(allEmployees, getAvatarConfigs_()),
    eom:              getEomCurrent_(),  // { employeeKey, since } | null
    roles:            getRoles_(),
    showSpiff:        spiffShowEnabled_(),   // kiosk staff cards show the SPIFF row
  };
}

/**
 * Flush the caches holding rendered staff lists, so a rename / new avatar / retirement shows on the
 * NEXT load instead of lingering for the 55s kiosk and 6-minute director TTLs.
 *
 * This used to be inline in saveSettings_, reached only when that route wrote nicknames or roles.
 * Those writes moved to Crew, so it is a named function now and the avatar write calls it too --
 * otherwise somebody rebuilds their face in #/avatar, sees nothing change, and does it again.
 */
function gxBustDisplayCaches_() {
  try {
    var _cc  = CacheService.getScriptCache();
    var keys = ['gc_dirall_v2_pp', 'gc_dirall_v2_mtd', 'gc_standings_v1', 'gc_aggticker_v1'];
    STORES.forEach(function (s) { keys.push('storeToday:' + s.slug, 'storeLB:' + s.slug); });
    _cc.removeAll(keys);
  } catch (e) {}
}

function saveSettings_(params) {
  var props = PropertiesService.getScriptProperties();
  var bustDisplay = false;   // still set by the settings this app owns; people data moved to Crew

  // The nicknames / excluded / roles branches are gone. Crew owns all three, and this app reads
  // them from GX Core. The Settings UI that posted them was removed with the Employees table, but
  // leaving the WRITE route live is how a second source of truth grows back -- a stray call would
  // have quietly repopulated local copies that the read path prefers over Crew for anyone Core does
  // not cover. savesettings still handles the settings this app genuinely owns (stretch,
  // discountTarget, goals), which is why the route itself stays.

  // Save stretch multiplier (0–0.05)
  if (params.stretch !== undefined) {
    var newS = parseFloat(params.stretch);
    if (isNaN(newS)) return { ok: false, error: 'Invalid stretch value' };
    newS = Math.max(0, Math.min(0.05, newS));

    // Auto-rescale stretch-derived manual PP overrides to the new stretch level.
    // "Stretch-derived" = stored value is within $50 of computedBase × (1 + oldStretch).
    // True manual overrides (e.g. Portland intentionally set above computed) are left alone.
    var oldS = parseFloat(props.getProperty(GC_STRETCH_KEY) || '0') || 0;
    if (Math.abs(newS - oldS) > 0.0001) {
      try {
        var manuals  = getManualPPGoals_();
        var rGoals   = getOrComputeGoals_();
        var yGoals   = getOrComputeYoYGoals_();
        var newManuals = Object.create(null);
        Object.keys(manuals).forEach(function(slug) {
          var storedPP = parseFloat(manuals[slug]) || 0;
          if (!storedPP) return;
          var gr           = (rGoals && rGoals[slug]) || {};
          var gy           = (yGoals && yGoals[slug]) || {};
          var g            = (activeGoalSource_(gr, gy) === 'yoy') ? gy : gr;
          var computedBase = g.ppGoal || 0;
          if (!computedBase) { newManuals[slug] = storedPP; return; }
          // Is the stored value close to what computedBase × (1+oldStretch) would be?
          var stretchDerived = Math.abs(storedPP - computedBase * (1 + oldS)) < 50;
          newManuals[slug] = stretchDerived
            ? Math.round(computedBase * (1 + newS))   // rescale to new stretch
            : storedPP;                                // preserve true manual override
          Logger.log('[stretch rescale] ' + slug
            + ' stored=$' + storedPP + ' base=$' + computedBase
            + ' derived=' + stretchDerived + ' → $' + newManuals[slug]);
        });
        props.setProperty(GC_MANUAL_PP_KEY, JSON.stringify(newManuals));
      } catch(rescaleErr) {
        Logger.log('[stretch rescale] error (non-fatal): ' + rescaleErr.message);
      }
    }

    props.setProperty(GC_STRETCH_KEY, String(newS));
    Logger.log('[stretch] saved: ' + (newS * 100).toFixed(1) + '%');
  }

  // Save discount target % (0.5–10%). Single source of truth = the incentive
  // budtender discountMaxPct; patched here so the incentive bonus line AND the
  // leaderboard color/KPI move together. Bust the director caches so it shows.
  if (params.discountTarget !== undefined) {
    var newT = parseFloat(params.discountTarget);   // percent, e.g. 2.0
    if (isNaN(newT)) return { ok: false, error: 'Invalid discount target' };
    newT = Math.max(0.5, Math.min(10, newT));
    var th = getIncentiveThresholds_();
    th.budtender.discountMaxPct = newT;
    props.setProperty(GC_INCENTIVE_THRESH_KEY, JSON.stringify(th));
    try {
      var _c = CacheService.getScriptCache();
      _c.remove('gc_dirall_v2_pp'); _c.remove('gc_dirall_v2_mtd');
    } catch (e) {}
    Logger.log('[discountTarget] saved: ' + newT + '%');
  }

  // Kiosk SPIFF row on/off. Compared against the STRING 'true' rather than coerced, so a stray
  // 'false' cannot read as truthy -- the classic text-boolean trap this suite has a rule about.
  if (params.showSpiff !== undefined) {
    var _showSpiff = String(params.showSpiff) === 'true';
    props.setProperty(GC_SPIFF_SHOW_KEY, _showSpiff ? 'true' : 'false');
    // The standings payload carries the row and is cached per store; without this the toggle
    // appears to do nothing for up to a minute and somebody clicks it again.
    bustDisplay = true;
    Logger.log('[showSpiff] saved: ' + _showSpiff);
  }

  if (bustDisplay) gxBustDisplayCaches_();

  return { ok: true };
}
