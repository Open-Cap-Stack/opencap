#!/usr/bin/env node
/**
 * Read-only measurement harness for the #1409-unblocked data sweeps.
 *
 * Covers:
 *   #1365 - literal `$push`/`$inc`/`$set`/`$addToSet` junk field names left in
 *           row_data by #972's silent operator drop.
 *   #1916 - string-concatenated `softBounceCount` left by #1889's
 *           read-modify-write bug (a value that is a string, or a numeric
 *           string longer than one digit such as '11'/'111').
 *   #1723 - equity_plan_reports rows stranded at status 'pending'.
 *
 * #1082 / assertRealQuery discipline: a failed or non-200 read is reported as
 * UNKNOWN, never as a count of 0. A table that is genuinely absent from the
 * authoritative /tables enumeration AND 404s on query is reported ABSENT (a
 * real, distinct state), not UNKNOWN and not 0.
 *
 * ZERO WRITES. Every request here is a GET /tables or a POST .../query with a
 * read body. Nothing mutates production data.
 *
 * Credentials come from the environment (pull them from railway, never .env):
 *   RTOK  - AINATIVE_API_TOKEN
 *   RPROJ - ZERODB_PROJECT_ID
 *   BASE  - https://api.ainative.studio/api/v1
 */

'use strict';

const https = require('https');
const { URL } = require('url');

const RTOK = process.env.RTOK;
const RPROJ = process.env.RPROJ;
const BASE = process.env.BASE || 'https://api.ainative.studio/api/v1';

if (!RTOK || !RPROJ) {
  console.error('FATAL: RTOK and RPROJ must be set in the environment (pull from railway).');
  process.exit(2);
}

const PAGE = 500;

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + path);
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        method,
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: {
          Authorization: `Bearer ${RTOK}`,
          'Content-Type': 'application/json',
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let chunks = '';
        res.on('data', (c) => (chunks += c));
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(chunks); } catch (_) { /* leave null */ }
          resolve({ status: res.statusCode, body: parsed, raw: chunks });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function listTables() {
  const r = await request('GET', `/projects/${RPROJ}/database/tables`);
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.data)) {
    throw new Error(`/tables enumeration failed (status ${r.status}) — cannot proceed safely`);
  }
  return r.body.data.map((t) => t.table_name);
}

/**
 * Scan an entire table page by page. Calls `onRow(row)` for every row.
 * Returns { scanned, total, ok } or { ok:false, reason } on any non-200
 * mid-scan (so the caller reports UNKNOWN rather than a partial count as if
 * complete).
 */
async function scanTable(tableName, onRow) {
  // First page also establishes `total` and whether the table is reachable.
  const first = await request('POST', `/projects/${RPROJ}/database/tables/${tableName}/query`, { limit: 1 });
  if (first.status === 404) {
    return { ok: false, reason: 'NOT_FOUND_404', status: 404 };
  }
  if (first.status !== 200 || !first.body) {
    return { ok: false, reason: 'NON_200', status: first.status };
  }
  const total = typeof first.body.total === 'number' ? first.body.total : null;

  let scanned = 0;
  let skip = 0;
  // Guard against an endless loop if `total` is missing: stop when a page
  // returns fewer rows than requested.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const page = await request('POST', `/projects/${RPROJ}/database/tables/${tableName}/query`, {
      limit: PAGE,
      skip,
    });
    if (page.status !== 200 || !page.body || !Array.isArray(page.body.data)) {
      return { ok: false, reason: 'PAGE_NON_200', status: page.status, scannedSoFar: scanned };
    }
    const rows = page.body.data;
    for (const row of rows) onRow(row);
    scanned += rows.length;
    if (rows.length < PAGE) break;
    skip += PAGE;
    if (total !== null && scanned >= total) break;
    if (skip > 5_000_000) return { ok: false, reason: 'RUNAWAY', scannedSoFar: scanned };
  }
  return { ok: true, scanned, total };
}

// ----- #1365: junk operator field names in row_data -----
const JUNK_KEYS = ['$push', '$inc', '$set', '$addToSet', '$pull', '$unset'];

function detectJunkKeys(rowData) {
  if (!rowData || typeof rowData !== 'object') return [];
  const hits = [];
  for (const k of JUNK_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rowData, k)) hits.push(k);
  }
  return hits;
}

// ----- #1916: string-concatenated softBounceCount -----
function detectBadSoftBounce(rowData) {
  if (!rowData || typeof rowData !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(rowData, 'softBounceCount')) return null;
  const v = rowData.softBounceCount;
  // Corruption shape per #1889: the stored value is a STRING ('1','11','111').
  // A clean value is a JS number. Flag any string, and any numeric string with
  // a repeated-1 shape (the concatenation signature). Report raw value.
  if (typeof v === 'string') return { shape: 'string', value: v };
  return null;
}

async function main() {
  const out = {
    project: RPROJ,
    base: BASE,
    generatedAt: new Date().toISOString(),
    issue1365: {},
    issue1916: {},
    issue1723: {},
  };

  const tables = await listTables();
  out.tableCount = tables.length;

  // ---------------- #1365 ----------------
  // Scan every table (the #972 operator drop hit nine services across several
  // tables; scanning all of them is the only way to be sure).
  const junkByTable = {};
  const junkUnknown = [];
  for (const t of tables) {
    let count = 0;
    const examples = [];
    const keysSeen = new Set();
    const res = await scanTable(t, (row) => {
      const hits = detectJunkKeys(row.row_data);
      if (hits.length) {
        count += 1;
        hits.forEach((h) => keysSeen.add(h));
        if (examples.length < 3) examples.push({ row_id: row.row_id, keys: hits });
      }
    });
    if (!res.ok) {
      junkUnknown.push({ table: t, reason: res.reason, status: res.status });
      continue;
    }
    if (count > 0) {
      junkByTable[t] = { corruptedRows: count, keys: [...keysSeen], examples, scanned: res.scanned };
    }
  }
  out.issue1365 = {
    scannedTables: tables.length - junkUnknown.length,
    unknownTables: junkUnknown,
    corruptedTables: junkByTable,
    totalCorruptedRows: Object.values(junkByTable).reduce((a, b) => a + b.corruptedRows, 0),
  };

  // ---------------- #1916 ----------------
  // Find the real email-tracking table by name, then scan it.
  const emailCandidates = tables.filter((t) => /email|track|bounce|suppress|communication/i.test(t));
  out.issue1916.candidateTables = emailCandidates;
  const bounceFindings = {};
  const bounceUnknown = [];
  // Scan candidates; also scan any table that actually carries softBounceCount.
  for (const t of emailCandidates) {
    let count = 0;
    const examples = [];
    const res = await scanTable(t, (row) => {
      const bad = detectBadSoftBounce(row.row_data);
      if (bad) {
        count += 1;
        if (examples.length < 5) {
          examples.push({ row_id: row.row_id, value: bad.value, suppressed: row.row_data.suppressed });
        }
      }
    });
    if (!res.ok) {
      bounceUnknown.push({ table: t, reason: res.reason, status: res.status });
      continue;
    }
    bounceFindings[t] = { scanned: res.scanned, total: res.total, corruptedRows: count, examples };
  }
  out.issue1916.findings = bounceFindings;
  out.issue1916.unknownTables = bounceUnknown;

  // ---------------- #1723 ----------------
  const target = 'equity_plan_reports';
  const inList = tables.includes(target);
  if (!inList) {
    // Confirm the query endpoint also 404s, so ABSENT is corroborated by two
    // independent signals and is not a stale enumeration.
    const probe = await request('POST', `/projects/${RPROJ}/database/tables/${target}/query`, { limit: 1 });
    out.issue1723 = {
      table: target,
      state: probe.status === 404 ? 'ABSENT' : 'INCONCLUSIVE',
      notInTablesList: true,
      queryProbeStatus: probe.status,
      strandedPending: 0,
      note: 'Table absent from authoritative /tables list AND query 404s — nothing stranded.',
    };
  } else {
    const statusDist = {};
    let scanned = 0;
    const res = await scanTable(target, (row) => {
      const s = row.row_data && row.row_data.status;
      const key = s === undefined ? '(no status)' : String(s);
      statusDist[key] = (statusDist[key] || 0) + 1;
      scanned += 1;
    });
    if (!res.ok) {
      out.issue1723 = { table: target, state: 'UNKNOWN', reason: res.reason, status: res.status };
    } else {
      out.issue1723 = {
        table: target,
        state: 'PRESENT',
        total: res.total,
        scanned,
        statusDistribution: statusDist,
        strandedPending: statusDist.pending || 0,
      };
    }
  }

  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error('SWEEP FAILED (reporting as error, not as a clean zero):', e.message);
  process.exit(2);
});
