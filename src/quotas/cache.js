import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeMeter, quotaResult } from './schema.js';

const CACHE_VERSION = 1;
const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function cachePath(environment = process.env) {
  const root = environment.VIBE_USAGE_QUOTA_CACHE_DIR?.trim()
    || join(homedir(), '.vibe-usage');
  return join(root, 'quota-cache.json');
}

function loadDocument(environment) {
  try {
    const parsed = JSON.parse(readFileSync(cachePath(environment), 'utf8'));
    if (!isRecord(parsed) || parsed.version !== CACHE_VERSION || !isRecord(parsed.products)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeDocument(document, environment) {
  try {
    const path = cachePath(environment);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(document)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    // The cache is disposable. A read-only home must not turn a successful
    // provider response into a CLI failure.
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Reset credits are optional facts with an expiry. A cached or remembered
// inventory only keeps what is still verifiable: a past date is a spent grant,
// and a grant without a date cannot be checked at all.
function liveResetCredits(raw, now) {
  if (!Number.isInteger(raw?.resetCredits) || raw.resetCredits <= 0) return null;
  if (!Array.isArray(raw.resetCreditsAt) || !raw.resetCreditsAt.length) {
    return { resetCredits: raw.resetCredits };
  }
  const dates = raw.resetCreditsAt
    .map(value => new Date(value))
    .filter(date => !Number.isNaN(date.getTime()) && date > now)
    .map(date => date.toISOString())
    .sort();
  if (!dates.length) return null;
  return {
    resetCredits: Math.min(raw.resetCredits, dates.length),
    resetCreditsAt: dates,
  };
}

export function quotaCacheScope(id, secret) {
  return createHash('sha256').update(`${id}\0${secret}`).digest('hex');
}

export function attachCacheScope(result, secret) {
  Object.defineProperty(result, 'cacheScope', {
    value: quotaCacheScope(result.id, secret), enumerable: false,
  });
  return result;
}

export function loadCachedQuota(id, scope, environment = process.env, now = new Date()) {
  if (!scope) return null;
  const raw = loadDocument(environment)?.products?.[id];
  if (!raw || raw.scope !== scope || raw.status !== 'ok' || !Array.isArray(raw.meters)) return null;
  try {
    const dataAsOf = new Date(raw.dataAsOf || raw.fetchedAt);
    if (Number.isNaN(dataAsOf.getTime()) || now.getTime() - dataAsOf.getTime() > MAX_CACHE_AGE_MS) {
      return null;
    }
    const meters = raw.meters.map(normalizeMeter).filter(meter => {
      if (meter.resetsAt) return new Date(meter.resetsAt) > now;
      if (meter.windowSeconds) {
        return dataAsOf.getTime() + meter.windowSeconds * 1000 > now.getTime();
      }
      return true;
    });
    if (!meters.length) return null;
    const credits = liveResetCredits(raw, now);
    return quotaResult({
      ...raw,
      id,
      status: 'ok',
      meters,
      source: 'cache',
      fetchedAt: raw.fetchedAt,
      dataAsOf: raw.dataAsOf || raw.fetchedAt,
      resetCredits: credits?.resetCredits,
      resetCreditsAt: credits?.resetCreditsAt,
    });
  } catch {
    return null;
  }
}

export function saveCachedQuota(result, scope, environment = process.env) {
  if (result?.status !== 'ok' || !scope) return;
  try {
    // All disposable-cache work belongs inside the failure boundary, including
    // path resolution and updating a document recovered from disk.
    const document = loadDocument(environment) || { version: CACHE_VERSION, products: {} };
    document.products[result.id] = {
      id: result.id,
      status: 'ok',
      meters: result.meters,
      planLabel: result.planLabel,
      resetCredits: result.resetCredits,
      resetCreditsAt: result.resetCreditsAt,
      creditBalance: result.creditBalance,
      fetchedAt: result.fetchedAt,
      dataAsOf: result.dataAsOf,
      scope,
    };
    writeDocument(document, environment);
  } catch {
    // The cache is disposable. A read-only home must not turn a successful
    // provider response into a CLI failure.
  }
}

// A fallback route can be blind to an optional field: Claude's CLI probe
// reports the windows but not the reset-credit inventory. Remember the
// authoritative read so a blind answer does not erase what the account holds.
export function rememberResetCredits(result, scope, environment = process.env) {
  if (!scope || !result || result.status !== 'ok') return;
  try {
    const document = loadDocument(environment) || { version: CACHE_VERSION, products: {} };
    if (!isRecord(document.remembered)) document.remembered = {};
    if (Number.isInteger(result.resetCredits) && result.resetCredits > 0) {
      document.remembered[result.id] = {
        scope,
        resetCredits: result.resetCredits,
        resetCreditsAt: Array.isArray(result.resetCreditsAt) ? result.resetCreditsAt : [],
      };
    } else {
      delete document.remembered[result.id];
    }
    writeDocument(document, environment);
  } catch {
    // Remembering is as disposable as the cache it lives beside.
  }
}

export function loadResetCredits(id, scope, environment = process.env, now = new Date()) {
  if (!scope) return null;
  try {
    const entry = loadDocument(environment)?.remembered?.[id];
    if (!isRecord(entry) || entry.scope !== scope) return null;
    const credits = liveResetCredits(entry, now);
    // Only a dated inventory can be carried to another route: a blind route
    // cannot prove an undated grant is still unspent.
    return credits?.resetCreditsAt ? credits : null;
  } catch {
    return null;
  }
}
