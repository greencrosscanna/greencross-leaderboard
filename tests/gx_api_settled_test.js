// ============================================================
//  SETTLED DAILY SALES FROM gx-api, BEHIND A SWITCH — settledSalesRows_ (dutchie_proxy.gs)
//
//  The switch is the Script Property SALES_DATA_SOURCE: unset/'sheets' = GXCore.getSalesDaily
//  (GX Core's Sheets cache), 'api' = gx-api. The FALLBACK is the safety property: gx-api's answer is
//  used only when EVERY store's request is a 200, ok:true, and has a row for EVERY day asked.
//  Anything else sends the whole call to GX Core — never a partial or short month.
//
//  §1 no direct GXCore.getSalesDaily( call anywhere but the helper's Sheets path
//  §2 switch off: no fetch at all
//  §3 switch on, all six clean: gx-api rows, one fetchAll, secret in a header and never the URL
//  §4 fallback: non-200, ok:false, short rows, one store failing out of six, a thrown fetch,
//     a row for the wrong store, a registry that never answered
//  §5 the datasource route: secret-gated, reads with no `set`, refuses an unknown value
//
//  Run:  node tests/gx_api_settled_test.js
// ============================================================

const fs = require('fs');
const path = require('path');
const H = require('./_harness.js');
const { _eq_, _ok_ } = H;

const REPO = path.join(__dirname, '..');
const SECRET = ['unit', 'test', 'deploy', 'value'].join('-');   // assembled: the push gate scans literals

const CORE = [
  { store_id: 'bend',        display_name: 'Century',    dutchie_name: 'Bend',        sort_order: 1 },
  { store_id: 'center',      display_name: 'Center',     dutchie_name: 'Center',      sort_order: 2 },
  { store_id: 'commercial',  display_name: 'Commercial', dutchie_name: 'Commercial',  sort_order: 3 },
  { store_id: 'hillsboro',   display_name: 'Baseline',   dutchie_name: 'Hillsboro',   sort_order: 4 },
  { store_id: 'portland-rd', display_name: 'Portland',   dutchie_name: 'Portland Rd', sort_order: 5 },
  { store_id: 'river-rd',    display_name: 'River',      dutchie_name: 'River Rd',    sort_order: 6, is_dc: true },
];
const IDS = CORE.map((s) => s.store_id);
const FROM = '2026-11-01', TO = '2026-11-03';
const DAYS = ['2026-11-01', '2026-11-02', '2026-11-03'];

let props, fetches, coreCalls, respond, storesThrow, cache = {}, cacheThrows = false;

function apiRows(id, days, net) { return days.map((d) => ({ date: d, store: id, net: net, gross: net + 10 })); }
function resp(code, body) {
  return { getResponseCode: () => code, getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}
const CORE_ROWS = [{ date: FROM, store: 'bend', net: 1 }];

function build() {
  fetches = []; coreCalls = []; cache = {}; cacheThrows = false;
  return H.load(['dutchie_proxy.gs', 'dutchie_fetch.gs', 'endpoints.gs', 'goals.gs', 'gx_roster.gs', 'auth.gs', 'discounts.gs', 'snapshot.gs'], {
    extraExports: 'lastSource: function () { return _settledSalesLastSource_; }',
    stubs: {
      GXCore: {
        getStores: function () { if (storesThrow) throw new Error('down'); return CORE; },
        getSalesDaily: function (s, f, t) { coreCalls.push([s, f, t]); return CORE_ROWS; },
        getKv: function () { return null; },
      },
      PropertiesService: { getScriptProperties: function () {
        return {
          getProperty: function (k) { return Object.prototype.hasOwnProperty.call(props, k) ? props[k] : null; },
          setProperty: function (k, v) { props[k] = String(v); return this; },
        };
      } },
      CacheService: { getScriptCache: function () {
        return {
          get: function (k) { if (cacheThrows) throw new Error('cache down'); return Object.prototype.hasOwnProperty.call(cache, k) ? cache[k] : null; },
          put: function (k, v) { if (cacheThrows) throw new Error('cache down'); cache[k] = v; },
          remove: function (k) { delete cache[k]; },
        };
      } },
      UrlFetchApp: {
        fetch: function () { throw new Error('single fetch must not be used'); },
        fetchAll: function (reqs) { fetches.push(reqs); return respond(reqs); },
      },
      ContentService: {
        createTextOutput: function (s) { return { body: s, setMimeType: function () { return this; } }; },
        MimeType: { JSON: 'JSON', JAVASCRIPT: 'JAVASCRIPT', TEXT: 'TEXT' },
      },
    },
  });
}

function storeOf(req) { return decodeURIComponent(/[?&]store=([^&]*)/.exec(req.url)[1]); }
function allClean(reqs) { return reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), DAYS, 100) })); }

function fresh(source) {
  props = { GX_DEPLOY_SECRET: SECRET };
  if (source !== undefined) props.SALES_DATA_SOURCE = source;
  storesThrow = false;
  respond = allClean;
  const A = build();
  A.refreshStoreRegistry_();
  return A;
}

/** Strip // and block comments so prose ABOUT the call is not counted as a call. */
function code(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
}

H.run('gx_api_settled', {

  // §1 ─────────────────────────────────────────────────────────
  noDirectGetSalesDailyOutsideTheHelper: function () {
    const files = fs.readdirSync(REPO).filter((f) => /\.(gs|html)$/.test(f));
    _ok_('found the backend files (floor, so an empty listing cannot pass)', files.filter((f) => /\.gs$/.test(f)).length >= 9);
    const hits = [];
    files.forEach(function (f) {
      const src = code(fs.readFileSync(path.join(REPO, f), 'utf8'));
      const re = /GXCore\s*(?:\.\s*getSalesDaily|\[\s*['"]getSalesDaily['"]\s*\])\s*\(/g;
      let m;
      while ((m = re.exec(src))) {
        const before = src.slice(0, m.index);
        const fn = /function\s+([A-Za-z0-9_$]+)\s*\([^)]*\)\s*\{[^]*$/.exec(before.slice(before.lastIndexOf('\nfunction ')));
        hits.push(f + ':' + (fn ? fn[1] : '?'));
      }
    });
    _eq_('exactly one call, inside coreSalesDaily_ — everything else goes through settledSalesRows_',
      hits, ['dutchie_proxy.gs:coreSalesDaily_']);
    // The three historical callers each go through the helper (eodGuard deliberately to the Sheets path).
    const goals = fs.readFileSync(path.join(REPO, 'goals.gs'), 'utf8');
    const ends = fs.readFileSync(path.join(REPO, 'endpoints.gs'), 'utf8');
    const snap = fs.readFileSync(path.join(REPO, 'snapshot.gs'), 'utf8');
    _ok_('goal history reads through settledSalesRows_', /settledSalesRows_\(''/.test(code(goals)));
    _ok_('standings read through settledSalesRows_', /settledSalesRows_\(''/.test(code(ends)));
    _ok_('the EOD tripwire still watches the Sheets cache', /coreSalesDaily_\(''/.test(code(snap)));
  },

  // §2 ─────────────────────────────────────────────────────────
  switchOffMakesNoFetch: function () {
    [undefined, 'sheets', '', 'API ', 'nonsense'].forEach(function (v) {
      const A = fresh(v);
      const label = 'SALES_DATA_SOURCE=' + JSON.stringify(v);
      if (v === 'API ') {   // case and whitespace are forgiven: that IS on
        A.settledSalesRows_('', FROM, TO);
        _eq_(label + ' counts as on', fetches.length, 1);
        return;
      }
      const rows = A.settledSalesRows_('', FROM, TO);
      _eq_(label + ': no request made', fetches.length, 0);
      _eq_(label + ': GX Core asked once, same arguments', coreCalls, [['', FROM, TO]]);
      _eq_(label + ': GX Core rows returned', rows, CORE_ROWS);
      _eq_(label + ': source recorded as gxcore', A.lastSource(), 'gxcore');
    });
  },

  // §3 ─────────────────────────────────────────────────────────
  switchOnAllCleanUsesTheApi: function () {
    const A = fresh('api');
    const rows = A.settledSalesRows_('', FROM, TO);
    _eq_('one fetchAll', fetches.length, 1);
    _eq_('one request per live store, by store_id, in board order', fetches[0].map(storeOf),
      ['hillsboro', 'center', 'bend', 'commercial', 'portland-rd', 'river-rd']);
    _ok_('secret travels in the x-gx-secret header', fetches[0].every((r) => r.headers['x-gx-secret'] === SECRET));
    _ok_('secret never in the URL', fetches[0].every((r) => r.url.indexOf(SECRET) === -1 && !/secret=/.test(r.url)));
    _ok_('muteHttpExceptions on, so a 500 is a code not a throw', fetches[0].every((r) => r.muteHttpExceptions === true));
    _ok_('right endpoint and range', fetches[0].every((r) => r.url.indexOf('https://gx-api.greencross.workers.dev/v1/sales/daily?') === 0 &&
      r.url.indexOf('from=' + FROM) > 0 && r.url.indexOf('to=' + TO) > 0));
    _eq_('GX Core not asked', coreCalls.length, 0);
    _eq_('6 stores x 3 days of rows', rows.length, 18);
    _ok_('rows carry store_id, the key gxStoreIdToAppSlug_ maps from', rows.every((r) => IDS.indexOf(r.store) !== -1));
    const map = A.gxStoreIdToAppSlug_();
    _ok_('every row maps to a board slug', rows.every((r) => !!map[r.store]));
    _eq_('source recorded as gx-api (feeds the standings source in libversion)', A.lastSource(), 'gx-api');
  },

  singleStoreLabelIsPinnedToItsStoreId: function () {
    const A = fresh('api');
    const rows = A.settledSalesRows_('century', FROM, TO);
    _eq_('a slug is asked by its store_id', fetches[0].map(storeOf), ['bend']);
    _eq_('its rows', rows.length, 3);
    fetches = []; coreCalls = [];
    A.settledSalesRows_('Somewhere Else', FROM, TO);
    _eq_('a label not on the list is not asked', fetches.length, 0);
    _eq_('and goes to GX Core', coreCalls.length, 1);
  },

  // §4 ─────────────────────────────────────────────────────────
  fallbackOnNon200: function () {
    const A = fresh('api');
    respond = (reqs) => reqs.map(() => resp(500, 'oops'));
    _eq_('GX Core rows', A.settledSalesRows_('', FROM, TO), CORE_ROWS);
    _eq_('GX Core asked once for the WHOLE call', coreCalls, [['', FROM, TO]]);
  },

  fallbackOnOkFalse: function () {
    const A = fresh('api');
    respond = (reqs) => reqs.map((r) => resp(200, { ok: false, error: 'unknown store', rows: apiRows(storeOf(r), DAYS, 1) }));
    _eq_('GX Core rows', A.settledSalesRows_('', FROM, TO), CORE_ROWS);
    _eq_('GX Core asked', coreCalls.length, 1);
  },

  fallbackOnShortRows: function () {
    const A = fresh('api');
    respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), DAYS.slice(0, 2), 1) }));
    _eq_('2 of 3 days → GX Core', A.settledSalesRows_('', FROM, TO), CORE_ROWS);
    // A duplicated day must not stand in for a missing one: 3 rows, 2 distinct dates.
    coreCalls = [];
    respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), [DAYS[0], DAYS[0], DAYS[1]], 1) }));
    _eq_('a repeated day is not a full count', A.settledSalesRows_('', FROM, TO), CORE_ROWS);
    _eq_('GX Core asked', coreCalls.length, 1);
  },

  fallbackWhenOneStoreOfSixFails: function () {
    ['http', 'okfalse', 'short', 'garbage'].forEach(function (kind) {
      const A = fresh('api');
      respond = (reqs) => reqs.map(function (r) {
        if (storeOf(r) !== 'river-rd') return resp(200, { ok: true, rows: apiRows(storeOf(r), DAYS, 100) });
        if (kind === 'http') return resp(503, '');
        if (kind === 'okfalse') return resp(200, { ok: false });
        if (kind === 'short') return resp(200, { ok: true, rows: apiRows('river-rd', DAYS.slice(1), 100) });
        return resp(200, '<html>not json');
      });
      const rows = A.settledSalesRows_('', FROM, TO);
      _eq_('river ' + kind + ': the WHOLE call is GX Core, not five stores of gx-api', rows, CORE_ROWS);
      _eq_('river ' + kind + ': GX Core asked once', coreCalls, [['', FROM, TO]]);
    });
  },

  fallbackOnThrownFetchAndOddRows: function () {
    let A = fresh('api');
    respond = () => { throw new Error('Address unavailable: https://gx-api.greencross.workers.dev/v1/sales/daily'); };
    _eq_('a transport failure → GX Core', A.settledSalesRows_('', FROM, TO), CORE_ROWS);

    A = fresh('api');
    respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r) === 'bend' ? 'center' : storeOf(r), DAYS, 1) }));
    _eq_('a row naming another store → GX Core', A.settledSalesRows_('', FROM, TO), CORE_ROWS);

    A = fresh('api');
    respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), DAYS.concat(['2026-11-04']), 1) }));
    _eq_('a row outside the range → GX Core', A.settledSalesRows_('', FROM, TO), CORE_ROWS);

    A = fresh('api');
    respond = (reqs) => reqs.slice(1).map(() => resp(200, { ok: true, rows: [] }));
    _eq_('fewer responses than requests → GX Core', A.settledSalesRows_('', FROM, TO), CORE_ROWS);
  },

  noTrustedStoreListMeansNoApiCall: function () {
    props = { GX_DEPLOY_SECRET: SECRET, SALES_DATA_SOURCE: 'api' };
    storesThrow = true; respond = allClean;
    const A = build();
    A.refreshStoreRegistry_();          // Core down, nothing remembered → compiled-in six
    _eq_('the registry never answered', A.refreshStoreRegistry_().source, 'known');
    _eq_('GX Core rows', A.settledSalesRows_('', FROM, TO), CORE_ROWS);
    _eq_('no request: a hardcoded list is not a completeness check', fetches.length, 0);
  },

  noSecretOrBadRangeMeansNoApiCall: function () {
    let A = fresh('api');
    delete props.GX_DEPLOY_SECRET;
    _eq_('no deploy secret → GX Core', A.settledSalesRows_('', FROM, TO), CORE_ROWS);
    _eq_('and nothing fetched', fetches.length, 0);
    A = fresh('api');
    A.settledSalesRows_('', '2025-01-01', '2026-11-03');
    _eq_('a range gx-api would refuse (> 400 days) is not asked', fetches.length, 0);
    A.settledSalesRows_('', TO, FROM);
    _eq_('nor an inverted one', fetches.length, 0);
    _eq_('both answered by GX Core', coreCalls.length, 2);
  },

  // §6 — gx-api and the Sheets cache are penny-identical, so the numbers cannot show which answered;
  // the datasource route reports the last read's source and, on a fallback, why.
  routeReportsLastSource: function () {
    const lastOf = (A) => JSON.parse(A.doGet({ parameter: { action: 'datasource', secret: SECRET } }).body).last;
    let A = fresh('api');
    A.settledSalesRows_('', FROM, TO);
    let l = lastOf(A);
    _eq_('clean api read → gx-api, no reason', [l && l.source, l && l.why, l && l.store, l && l.from, l && l.to], ['gx-api', '', '', FROM, TO]);
    _ok_('stamped with an instant', !!(l && /^\d{4}-\d{2}-\d{2}T/.test(l.at)));

    A = fresh('api');
    respond = (reqs) => reqs.map(function (r) {
      return storeOf(r) === 'river-rd' ? resp(503, '') : resp(200, { ok: true, rows: apiRows(storeOf(r), DAYS, 1) });
    });
    A.settledSalesRows_('', FROM, TO);
    l = lastOf(A);
    _eq_('one store failing → gxcore, naming the store and why', [l && l.source, l && l.why], ['gxcore', 'river-rd: http_503']);

    A = fresh('api');
    delete props.GX_DEPLOY_SECRET;
    A.settledSalesRows_('', FROM, TO);
    props.GX_DEPLOY_SECRET = SECRET;
    l = lastOf(A);
    _eq_('no secret → gxcore, says so', [l && l.source, l && l.why], ['gxcore', 'no GX_DEPLOY_SECRET']);

    A = fresh('sheets');
    A.settledSalesRows_('', FROM, TO);
    l = lastOf(A);
    _eq_('switch off → gxcore, switch off', [l && l.source, l && l.why], ['gxcore', 'switch off']);

    A = fresh('api');
    cacheThrows = true;
    _eq_('a cache failure never fails the read', A.settledSalesRows_('', FROM, TO).length, 18);
    _eq_('…and the route still answers, last null', lastOf(A), null);
  },

  datesInclusiveAcrossDst: function () {
    const A = fresh();
    _eq_('a DST change does not drop or double a day', A.datesInclusive_('2026-11-01', '2026-11-02'), ['2026-11-01', '2026-11-02']);
    _eq_('month end', A.datesInclusive_('2026-02-27', '2026-03-01'), ['2026-02-27', '2026-02-28', '2026-03-01']);
    _eq_('one day', A.datesInclusive_('2026-11-05', '2026-11-05').length, 1);
  },

  // §5 ─────────────────────────────────────────────────────────
  datasourceRoute: function () {
    const A = fresh();
    const call = (p) => JSON.parse(A.doGet({ parameter: Object.assign({ action: 'datasource' }, p) }).body);
    _eq_('no secret → refused', call({}).ok, false);
    _eq_('wrong secret → refused', call({ secret: 'nope', set: 'api' }).ok, false);
    _ok_('…and nothing written', !('SALES_DATA_SOURCE' in props));
    _eq_('read with no set (nothing read yet: last is null)', call({ secret: SECRET }), { ok: true, app: 'performance', now: 'sheets', last: null });
    _eq_('set=api', call({ secret: SECRET, set: 'api' }), { ok: true, app: 'performance', was: 'sheets', now: 'api' });
    _eq_('property written', props.SALES_DATA_SOURCE, 'api');
    ['constructor', '__proto__', 'toString', 'live', ''].forEach(function (bad) {
      const r = call({ secret: SECRET, set: bad });
      if (bad === '') { _eq_('empty set reads', r.now, 'api'); return; }
      _eq_('refuses ' + bad, r.ok, false);
    });
    _eq_('a refusal leaves it as it was', props.SALES_DATA_SOURCE, 'api');
    _eq_('set=sheets rolls back', call({ secret: SECRET, set: 'sheets' }).now, 'sheets');
  },
});
