import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { attachCacheScope } from '../cache.js';
import { quotaResult } from '../schema.js';
import { isSqliteUnavailableError, queryDbJson, sqliteUnavailableError } from '../../parsers/sqlite.js';

const PRODUCT_ID = 'opencode-go';
const GO_INTEGRATION_ID = 'opencode-go';
const CONSOLE_INTEGRATION_ID = 'opencode';
const DEFAULT_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
const CONSOLE_STATUS_URL = 'https://opencode.ai/console/api/go/status';
const CONSOLE_SERVER = 'https://opencode.ai/console';
// Console workspaces carry a `wrk_` id on current sign-ins; older stored
// credentials still carry `org_`, so both prefixes count and nothing else.
const ORGANIZATION_ID_PATTERN = /^(?:org|wrk)_[A-Za-z0-9]+$/;
const CONSOLE_PRODUCTS = new Set(['go', 'go-plus']);
const PLAN_LABELS = new Map([['go', 'Go'], ['go-plus', 'Go Plus']]);

// The usage endpoint reports the three windows OpenCode Go enforces (rolling /
// weekly / monthly). It does not return the rolling window length, but the
// official console labels the rolling window "5 hours", so the meter reuses
// that window name; weekly/monthly are calendar windows whose reset instant
// travels with the response.
const METER_ORDER = [
  ['rolling', '5h'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly'],
];

// The Console reports the same three windows as micro-cents, under names that
// follow its page rather than the usage API. The normalized ids match the
// usage API's so a client sees one shape whichever route answered.
const CONSOLE_METER_ORDER = [
  ['fiveHour', 'rolling', '5h'],
  ['week', 'weekly', 'Weekly'],
  ['month', 'monthly', 'Monthly'],
];

/** Data roots scanned for the OpenCode credential store, in order. */
export function openCodeDataRoots(environment = process.env, home = homedir()) {
  const override = environment.VIBE_USAGE_OPENCODE_DIRS?.trim();
  if (override) {
    return override.split(delimiter).map(value => value.trim()).filter(Boolean);
  }
  // OpenCode keeps its data under xdg-basedir on every OS: XDG_DATA_HOME when
  // set, <home>/.local/share otherwise. The parser (opencode-roots.js) already
  // reads it that way; hardcoding the default here made a relocated store show
  // its usage with no quota beside it.
  const dataHome = environment.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
  return [join(dataHome, 'opencode')];
}

export function openCodeDbPath(root) {
  return join(root, 'opencode.db');
}

function date(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function credentialValue(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return record(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readKey(entry) {
  return text(entry?.key) || text(entry?.token);
}

/**
 * The active Console sign-in from the shared `opencode` entry: an OAuth access
 * token, the Console origin, and the selected workspace. A stored credential
 * from another origin (or without a workspace) is not a Console login and is
 * left alone. Only these fields are read; nothing else in the entry is used.
 */
function consoleCredential(entry) {
  if (entry?.type !== 'oauth') return null;
  const access = text(entry.access);
  const metadata = record(entry.metadata) ? entry.metadata : {};
  const server = text(metadata.server) || text(entry.server);
  const orgID = text(metadata.orgID) || text(entry.orgID);
  if (!access || server !== CONSOLE_SERVER || !ORGANIZATION_ID_PATTERN.test(orgID)) return null;
  const expires = Number(entry.expires);
  return { access, orgID, expires: Number.isFinite(expires) && expires > 0 ? expires : null };
}

/**
 * Reads only the two credential entries that can serve OpenCode Go: its own
 * key and the shared Console login. The value is the client's own JSON blob
 * (`{ type: 'key', key }` or `{ type: 'oauth', access, metadata }`); nothing
 * else in the row or database is selected, logged, cached, or uploaded.
 */
function readCredentialTable(root) {
  const dbPath = openCodeDbPath(root);
  if (!existsSync(dbPath)) return { status: 'missing' };
  try {
    const rows = queryDbJson(dbPath, `SELECT integration_id, value FROM credential
      WHERE integration_id IN ('${GO_INTEGRATION_ID}', '${CONSOLE_INTEGRATION_ID}')
      ORDER BY coalesce(active, 1) DESC, time_updated DESC`);
    let goKey = '';
    let shared = null;
    for (const row of rows) {
      const parsed = credentialValue(row?.value);
      if (!parsed) continue;
      if (row.integration_id === GO_INTEGRATION_ID) {
        if (!goKey) goKey = readKey(parsed);
      } else if (!shared) {
        shared = parsed;
      }
    }
    const console = consoleCredential(shared);
    const sharedKey = readKey(shared);
    const key = goKey || sharedKey;
    if (console || key) return { status: 'ok', console, key };
    return { status: 'missing' };
  } catch (error) {
    if (isSqliteUnavailableError(error)) return { status: 'unavailable' };
    // An older/newer schema without the credential table simply has no login.
    if (/no such table|no such column/i.test(error?.message || '')) return { status: 'missing' };
    return { status: 'error' };
  }
}

/**
 * Fallback for the pre-2.x layout, which keeps the same key as plain JSON in
 * `auth.json` (`{"opencode": {"type": "api", "key": "sk-..."}}`). Only that one
 * entry is read; sibling provider credentials in the file are never inspected,
 * and the key is returned to the caller without ever being logged or cached.
 * The credential table stays authoritative when it holds a login — it is the
 * Go-specific record, while `auth.json` also holds non-Go keys.
 */
function readAuthFile(root) {
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(join(root, 'auth.json'), 'utf8'));
  } catch {
    return { status: 'missing' };
  }
  const key = parsed?.opencode?.key;
  const trimmed = typeof key === 'string' ? key.trim() : '';
  return trimmed ? { status: 'ok', key: trimmed } : { status: 'missing' };
}

/**
 * The Go login for one data root, or a failure to report. The credential table
 * wins; `auth.json` covers stores that never migrated, and fills a key when the
 * table only holds a Console sign-in. A concrete table read failure is
 * preserved only when the fallback has no key either, so an unreadable database
 * cannot hide a perfectly good login.
 */
function readCredential(root) {
  const table = readCredentialTable(root);
  if (table.status === 'ok') {
    if (table.key) return table;
    const authFile = readAuthFile(root);
    return authFile.status === 'ok' ? { ...table, key: authFile.key } : table;
  }
  const authFile = readAuthFile(root);
  if (authFile.status === 'ok') return { status: 'ok', console: null, key: authFile.key };
  return table;
}

function findCredential(environment, home) {
  let credential = { status: 'missing' };
  for (const root of openCodeDataRoots(environment, home)) {
    const found = readCredential(root);
    if (found.status === 'ok') return found;
    // Keep the first concrete read failure; a missing database just means the
    // next configured root may hold the login.
    if (found.status !== 'missing' && credential.status === 'missing') credential = found;
  }
  return credential;
}

export function parseOpenCodeGoUsage(payload) {
  if (!record(payload)) {
    throw new Error('OpenCode usage response is not an object');
  }
  const usage = payload.usage;
  const meters = [];
  for (const [id, label] of METER_ORDER) {
    const item = usage?.[id];
    if (!record(item)) continue;
    const percent = Number(item.percent);
    if (!Number.isFinite(percent)) continue;
    const meter = { id, label, utilization: Math.max(0, Math.min(100, percent)) };
    const resetsAt = date(item.resetsAt);
    if (resetsAt) meter.resetsAt = resetsAt.toISOString();
    meters.push(meter);
  }
  return meters;
}

/**
 * An amount the Console reports as integer micro-cents in a decimal string. A
 * missing, negative, or unparseable amount is not usable data, and a zero limit
 * would divide by zero, so each window is validated on its own.
 */
function microCents(value) {
  if (value === null || value === undefined || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

/**
 * The Console Go status carries the plan (`product`) beside the same three
 * windows, with the exact fraction the Console page rounds; the usage API only
 * reports a floored integer percent.
 */
export function parseConsoleGoUsage(payload) {
  const meters = record(payload?.access?.meters) ? payload.access.meters : null;
  if (!meters) return { planLabel: undefined, meters: [] };
  const product = text(payload.product);
  const planLabel = CONSOLE_PRODUCTS.has(product) ? PLAN_LABELS.get(product) : undefined;
  if (!planLabel) return { planLabel: undefined, meters: [] };
  const parsed = [];
  for (const [source, id, label] of CONSOLE_METER_ORDER) {
    const meter = record(meters[source]) ? meters[source] : null;
    if (!meter) continue;
    const limit = microCents(meter.limitMicroCents);
    const used = microCents(meter.usedMicroCents);
    const resetsAt = date(meter.resetsAt);
    if (limit === null || limit <= 0 || used === null || !resetsAt) continue;
    parsed.push({
      id,
      label,
      utilization: Math.max(0, Math.min(100, (used / limit) * 100)),
      resetsAt: resetsAt.toISOString(),
    });
  }
  return { planLabel, meters: parsed };
}

async function readConsoleStatus({ access, orgID }, { fetchImpl, timeoutMs }) {
  const headers = { Authorization: `Bearer ${access}`, Accept: 'application/json' };
  // An API key belongs to one workspace and needs no organization; a Console
  // sign-in must name the selected one.
  if (orgID) headers['x-org-id'] = orgID;
  const response = await fetchImpl(CONSOLE_STATUS_URL, {
    method: 'GET',
    headers,
    // The bearer token belongs to opencode.ai/console; never follow a redirect
    // that would forward it to another origin.
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`OpenCode Console Go status API returned HTTP ${response.status}`), {
      httpStatus: response.status,
    });
  }
  const parsed = parseConsoleGoUsage(await response.json().catch(() => null));
  if (!parsed.meters.length) throw new Error('OpenCode Console Go status returned no window');
  return parsed;
}

function consoleFailure(error, now) {
  const status = error?.httpStatus;
  if (status === 401) {
    return quotaResult({
      id: PRODUCT_ID,
      status: 'unauthorized',
      message: 'OpenCode Console sign-in expired; sign in again in OpenCode',
      fetchedAt: now,
    });
  }
  if (status === 403) {
    return quotaResult({
      id: PRODUCT_ID,
      status: 'no_data',
      emptyReason: 'notEntitled',
      message: 'OpenCode Go subscription is not active',
      fetchedAt: now,
    });
  }
  return quotaResult({
    id: PRODUCT_ID,
    status: 'retryable_error',
    message: error?.name === 'TimeoutError'
      ? 'OpenCode Console Go status request timed out'
      : error?.message || 'OpenCode Console Go status request failed',
    fetchedAt: now,
  });
}

async function fetchWithConsoleSignIn(credential, options) {
  const { now } = options;
  const scope = result => attachCacheScope(result, credential.console.access);
  // An expired sign-in cannot be renewed by the CLI, and its token would only
  // come back 401; report it without a network round trip.
  if (credential.console.expires !== null && credential.console.expires <= now.getTime()) {
    return credential.key
      ? null
      : scope(quotaResult({
        id: PRODUCT_ID,
        status: 'expired_credentials',
        message: 'OpenCode Console sign-in expired; sign in again in OpenCode',
        fetchedAt: now,
      }));
  }
  try {
    const usage = await readConsoleStatus(credential.console, options);
    return scope(quotaResult({
      id: PRODUCT_ID,
      status: 'ok',
      meters: usage.meters,
      planLabel: usage.planLabel,
      fetchedAt: now,
      dataAsOf: now,
    }));
  } catch (error) {
    return credential.key ? null : scope(consoleFailure(error, now));
  }
}

async function fetchWithKey(token, options) {
  const { fetchImpl, usageURL, now, timeoutMs } = options;
  const scope = result => attachCacheScope(result, token);

  // An API key also opens the Console Go status, which names the plan and keeps
  // the fraction the Console page shows. Best effort: any failure falls back to
  // the usage API, whose errors stay the API-key contract.
  const consoleUsage = await readConsoleStatus({ access: token, orgID: '' }, { fetchImpl, timeoutMs })
    .catch(() => null);
  if (consoleUsage) {
    return scope(quotaResult({
      id: PRODUCT_ID,
      status: 'ok',
      meters: consoleUsage.meters,
      planLabel: consoleUsage.planLabel,
      fetchedAt: now,
      dataAsOf: now,
    }));
  }

  try {
    const response = await fetchImpl(usageURL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401) {
      return scope(quotaResult({
        id: PRODUCT_ID,
        status: 'unauthorized',
        message: 'OpenCode Go rejected the saved API key',
        fetchedAt: now,
      }));
    }
    if (response.status === 403) {
      // A valid OpenCode key without an active Go subscription. The reason
      // travels machine-readably so a client can say "not subscribed" instead
      // of showing a neutral empty state.
      return scope(quotaResult({
        id: PRODUCT_ID,
        status: 'no_data',
        emptyReason: 'notEntitled',
        message: 'OpenCode Go subscription is not active',
        fetchedAt: now,
      }));
    }
    if (!response.ok) {
      return scope(quotaResult({
        id: PRODUCT_ID,
        status: 'retryable_error',
        message: `OpenCode usage API returned HTTP ${response.status}`,
        fetchedAt: now,
      }));
    }
    const meters = parseOpenCodeGoUsage(await response.json());
    return scope(quotaResult({
      id: PRODUCT_ID,
      status: meters.length ? 'ok' : 'no_data',
      meters,
      message: meters.length ? undefined : 'OpenCode usage API returned no window',
      fetchedAt: now,
      dataAsOf: now,
    }));
  } catch (error) {
    return scope(quotaResult({
      id: PRODUCT_ID,
      status: 'retryable_error',
      message: error?.name === 'TimeoutError'
        ? 'OpenCode usage request timed out'
        : 'OpenCode usage request failed',
      fetchedAt: now,
    }));
  }
}

export async function fetchOpenCodeGoQuota({
  environment = process.env,
  home = homedir(),
  fetchImpl = globalThis.fetch,
  usageURL = DEFAULT_USAGE_URL,
  now = new Date(),
  timeoutMs = 10_000,
} = {}) {
  const credential = findCredential(environment, home);
  if (credential.status === 'unavailable') {
    return quotaResult({
      id: PRODUCT_ID,
      status: 'retryable_error',
      message: sqliteUnavailableError('OpenCode Go').message,
      fetchedAt: now,
    });
  }
  if (credential.status === 'error') {
    return quotaResult({
      id: PRODUCT_ID,
      status: 'retryable_error',
      message: 'OpenCode credential store could not be read',
      fetchedAt: now,
    });
  }
  if (credential.status !== 'ok') {
    return quotaResult({
      id: PRODUCT_ID,
      status: 'missing_credentials',
      message: 'OpenCode Go is not logged in',
      fetchedAt: now,
    });
  }

  // A Console sign-in serves OpenCode Go once it exists; the `opencode-go` API
  // key is the fallback for accounts without one, and for a Console read that
  // fails (no Go in that workspace, an endpoint change, a hiccup).
  if (credential.console) {
    const result = await fetchWithConsoleSignIn(credential, { fetchImpl, timeoutMs, now });
    if (result) return result;
  }
  if (credential.key) return fetchWithKey(credential.key, { fetchImpl, usageURL, timeoutMs, now });

  return quotaResult({
    id: PRODUCT_ID,
    status: 'missing_credentials',
    message: 'OpenCode Go is not logged in',
    fetchedAt: now,
  });
}
