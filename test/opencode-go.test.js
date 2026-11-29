import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fetchOpenCodeGoQuota, openCodeDataRoots, openCodeDbPath, parseOpenCodeGoUsage } from '../src/quotas/providers/opencode-go.js';
import { quotaResult } from '../src/quotas/schema.js';

const require = createRequire(import.meta.url);

const usagePayload = {
  usage: {
    rolling: { status: 'ok', percent: 3, resetsAt: '2026-09-22T20:51:03.221Z' },
    weekly: { status: 'ok', percent: 1, resetsAt: '2026-09-28T00:00:00.221Z' },
    monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-10-22T15:41:26.221Z' },
  },
};

function quote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Writes an OpenCode-shaped credential database at `<root>/opencode.db`. */
function credentialFixture(root, rows = [{ integrationId: 'opencode-go', value: { type: 'key', key: 'sk-test-key' } }]) {
  mkdirSync(root, { recursive: true });
  const path = openCodeDbPath(root);
  const sql = 'CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER, time_updated INTEGER);'
    + rows.map((row, index) => `INSERT INTO credential VALUES (${quote(`cred-${index}`)},${quote(row.integrationId)},`
      + `${quote(JSON.stringify(row.value))},${row.active ?? 1},${index});`).join('');
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { /* Node 20 uses the CLI. */ }
  if (DatabaseSync) {
    const db = new DatabaseSync(path);
    try { db.exec(sql); } finally { db.close(); }
  } else {
    execFileSync('sqlite3', [path], { input: sql });
  }
  return path;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function withFixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-opencode-go-'));
  const dataRoot = join(root, 'opencode');
  try {
    return await run(dataRoot);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('OpenCode Go parser maps the three official windows and clamps malformed input', () => {
  const meters = parseOpenCodeGoUsage(usagePayload);
  assert.deepEqual(meters, [
    { id: 'rolling', label: '5h', utilization: 3, resetsAt: '2026-09-22T20:51:03.221Z' },
    { id: 'weekly', label: 'Weekly', utilization: 1, resetsAt: '2026-09-28T00:00:00.221Z' },
    { id: 'monthly', label: 'Monthly', utilization: 100, resetsAt: '2026-10-22T15:41:26.221Z' },
  ]);

  assert.deepEqual(parseOpenCodeGoUsage({
    usage: {
      rolling: { percent: 250, resetsAt: 'not-a-date' },
      weekly: { percent: 'nope' },
      monthly: null,
    },
  }), [{ id: 'rolling', label: '5h', utilization: 100 }]);
  assert.throws(() => parseOpenCodeGoUsage([]), /not an object/);
});

test('OpenCode Go fetch sends the stored key as bearer auth and never leaks it', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot);
  const requests = [];
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    now: new Date('2026-09-22T16:00:00Z'),
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return jsonResponse(usagePayload);
    },
  });

  assert.deepEqual(requests.map(request => request.url), [
    'https://opencode.ai/console/api/go/status',
    'https://opencode.ai/zen/go/v1/usage',
  ]);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer sk-test-key');
  assert.equal(requests[0].options.headers['x-org-id'], undefined);
  assert.equal(requests[1].options.headers.Authorization, 'Bearer sk-test-key');
  assert.equal(result.status, 'ok');
  assert.equal(result.source, 'live');
  assert.equal(result.meters.length, 3);
  assert.equal(result.meters[0].label, '5h');
  assert.equal(result.dataAsOf, '2026-09-22T16:00:00.000Z');
  assert.equal(typeof result.cacheScope, 'string');
  assert.equal(result.cacheScope.length, 64);
  assert.equal(JSON.stringify(result).includes('sk-test-key'), false);
  assert.equal(Object.keys(result).includes('cacheScope'), false);
}));

test('OpenCode Go fetch reports missing logins without reaching the network', async () => withFixture(async dataRoot => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return jsonResponse(usagePayload); };
  const missingDatabase = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl,
  });
  assert.equal(missingDatabase.status, 'missing_credentials');
  assert.deepEqual(missingDatabase.meters, []);

  credentialFixture(dataRoot, [{ integrationId: 'anthropic', value: { type: 'key', key: 'sk-other' } }]);
  const unrelatedCredential = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl,
  });
  assert.equal(unrelatedCredential.status, 'missing_credentials');
  assert.equal(calls, 0);
}));

const CONSOLE_STATUS_URL = 'https://opencode.ai/console/api/go/status';

function consolePayload(product = 'go') {
  return {
    product,
    access: {
      meters: {
        fiveHour: { limitMicroCents: '1000000000', usedMicroCents: '100000000', resetsAt: '2026-11-29T17:56:19.000Z' },
        week: { limitMicroCents: '2500000000', usedMicroCents: '500000000', resetsAt: '2026-11-30T00:00:00.000Z' },
        month: { limitMicroCents: '5000000000', usedMicroCents: '2500000000', resetsAt: '2026-12-29T12:51:32.000Z' },
      },
    },
  };
}

function consoleLogin(overrides = {}) {
  return {
    type: 'oauth',
    access: 'console-access-token',
    refresh: 'console-refresh-token',
    expires: Date.parse('2026-12-29T12:00:00Z'),
    metadata: {
      server: 'https://opencode.ai/console',
      orgID: 'wrk_test123',
      accountID: 'acc_test',
    },
    ...overrides,
  };
}

test('OpenCode Go reads the Console Go status for a Console sign-in and names the plan', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot, [{ integrationId: 'opencode', value: consoleLogin() }]);
  const requests = [];
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    now: new Date('2026-11-29T12:00:00Z'),
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return jsonResponse(consolePayload());
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, CONSOLE_STATUS_URL);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer console-access-token');
  assert.equal(requests[0].options.headers['x-org-id'], 'wrk_test123');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(result.status, 'ok');
  assert.equal(result.planLabel, 'Go');
  assert.deepEqual(result.meters.map(meter => [meter.label, meter.utilization]), [
    ['5h', 10],
    ['7d', 20],
    ['Month', 50],
  ]);
  assert.equal(result.meters[0].resetsAt, '2026-11-29T17:56:19.000Z');
  assert.equal(result.dataAsOf, '2026-11-29T12:00:00.000Z');
  assert.equal(JSON.stringify(result).includes('console-access-token'), false);
  assert.equal(Object.keys(result).includes('cacheScope'), false);
}));

test('OpenCode Go names the Go Plus plan from the Console product', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot, [{ integrationId: 'opencode', value: consoleLogin() }]);
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    now: new Date('2026-11-29T12:00:00Z'),
    fetchImpl: async () => jsonResponse(consolePayload('go-plus')),
  });

  assert.equal(result.status, 'ok');
  assert.equal(result.planLabel, 'Go Plus');
}));

test('OpenCode Go reports an expired Console sign-in without a request', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot, [{
    integrationId: 'opencode',
    value: consoleLogin({ expires: Date.parse('2026-11-01T00:00:00Z') }),
  }]);
  let calls = 0;
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    now: new Date('2026-11-29T12:00:00Z'),
    fetchImpl: async () => { calls += 1; return jsonResponse(consolePayload()); },
  });

  assert.equal(result.status, 'expired_credentials');
  assert.match(result.message, /sign in again/);
  assert.equal(calls, 0);
}));

test('OpenCode Go maps Console sign-in failures when no API key is available', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot, [{ integrationId: 'opencode', value: consoleLogin() }]);
  const fetch = (payload, status = 200) => fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    now: new Date('2026-11-29T12:00:00Z'),
    fetchImpl: async () => jsonResponse(payload, status),
  });

  const unauthorized = await fetch({ type: 'error' }, 401);
  assert.equal(unauthorized.status, 'unauthorized');
  assert.match(unauthorized.message, /sign in again/);

  const notEntitled = await fetch({ type: 'error' }, 403);
  assert.equal(notEntitled.status, 'no_data');
  assert.equal(notEntitled.emptyReason, 'notEntitled');

  assert.equal((await fetch({ type: 'error' }, 500)).status, 'retryable_error');
  // A reachable Console that answers without a Go plan is not a quota.
  assert.equal((await fetch({ access: { meters: {} } })).status, 'retryable_error');
}));

test('OpenCode Go accepts an API key on the shared OpenCode integration', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot, [{ integrationId: 'opencode', value: { type: 'key', key: 'sk-shared-key' } }]);
  const requests = [];
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return jsonResponse(consolePayload());
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, CONSOLE_STATUS_URL);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer sk-shared-key');
  assert.equal(requests[0].options.headers['x-org-id'], undefined);
  assert.equal(result.status, 'ok');
  assert.equal(result.planLabel, 'Go');
}));

test('OpenCode Go falls back to the usage API when the Console rejects a key', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot, [{ integrationId: 'opencode', value: { type: 'key', key: 'sk-shared-key' } }]);
  const requests = [];
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return url === CONSOLE_STATUS_URL ? jsonResponse({ type: 'error' }, 404) : jsonResponse(usagePayload);
    },
  });

  assert.deepEqual(requests.map(request => request.url), [CONSOLE_STATUS_URL, 'https://opencode.ai/zen/go/v1/usage']);
  assert.equal(result.status, 'ok');
  assert.equal(result.meters.length, 3);
}));

test('OpenCode Go falls back to the Go key when the Console sign-in fails', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot, [
    { integrationId: 'opencode', value: consoleLogin() },
    { integrationId: 'opencode-go', value: { type: 'key', key: 'sk-go-row-key' } },
  ]);
  const requests = [];
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    now: new Date('2026-11-29T12:00:00Z'),
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return url === CONSOLE_STATUS_URL ? jsonResponse({ type: 'error' }, 401) : jsonResponse(usagePayload);
    },
  });

  assert.equal(result.status, 'ok');
  assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer sk-go-row-key');
}));

test('OpenCode Go fetch maps authorization, entitlement, and transport failures', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot);
  const fetch = status => fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async () => jsonResponse({ type: 'error' }, status),
  });

  assert.equal((await fetch(401)).status, 'unauthorized');
  assert.equal((await fetch(403)).status, 'no_data');
  assert.equal((await fetch(500)).status, 'retryable_error');

  const timedOut = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); },
  });
  assert.equal(timedOut.status, 'retryable_error');
  assert.match(timedOut.message, /timed out/);

  const malformed = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async () => new Response('not json', { status: 200 }),
  });
  assert.equal(malformed.status, 'retryable_error');
}));

test('OpenCode Go data roots default to the OpenCode data directory and honor the override', () => {
  // Build every expectation with the platform's own rules: the provider joins
  // with node:path and splits the override on the platform delimiter, so a
  // hardcoded POSIX literal (or a `:`-joined override) fails on Windows.
  assert.deepEqual(openCodeDataRoots({}, '/Users/example'),
    [join('/Users/example', '.local', 'share', 'opencode')]);
  assert.deepEqual(
    openCodeDataRoots(
      { VIBE_USAGE_OPENCODE_DIRS: ['/a/opencode', '/b/opencode'].join(delimiter) },
      '/Users/example'
    ),
    ['/a/opencode', '/b/opencode']
  );
  // OpenCode follows xdg-basedir, so a relocated data home moves the store with
  // it. The parser reads XDG_DATA_HOME; the quota provider has to agree, or the
  // dashboard shows usage for a store it cannot find a quota for.
  assert.deepEqual(
    openCodeDataRoots({ XDG_DATA_HOME: '/data' }, '/Users/example'),
    [join('/data', 'opencode')]
  );
  // An explicit override outranks the data home, like it does everywhere else.
  assert.deepEqual(
    openCodeDataRoots(
      { VIBE_USAGE_OPENCODE_DIRS: '/a/opencode', XDG_DATA_HOME: '/data' },
      '/Users/example'
    ),
    ['/a/opencode']
  );
});

test('OpenCode Go folds a pre-2.x auth.json login in when the credential table has no Go row', async () => withFixture(async dataRoot => {
  // 1.x data home: a credential table exists but holds no `opencode-go` row,
  // and the CLI's own auth.json carries the key the usage endpoint accepts.
  credentialFixture(dataRoot, [{ integrationId: 'anthropic', value: { type: 'oauth', access: 'must-not-be-read' } }]);
  writeFileSync(join(dataRoot, 'auth.json'), JSON.stringify({
    anthropic: { type: 'oauth', access: 'must-not-be-read' },
    opencode: { type: 'api', key: '  sk-auth-file-key  ' },
  }));

  const requests = [];
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    now: new Date('2026-09-26T09:00:00Z'),
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return jsonResponse(usagePayload);
    },
  });

  assert.equal(result.status, 'ok');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer sk-auth-file-key');
  assert.equal(JSON.stringify(result).includes('sk-auth-file-key'), false);
}));

test('OpenCode Go prefers the Go-specific credential row over auth.json', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot, [{ integrationId: 'opencode-go', value: { type: 'key', key: 'sk-go-row-key' } }]);
  writeFileSync(join(dataRoot, 'auth.json'), JSON.stringify({
    opencode: { type: 'api', key: 'sk-auth-file-key' },
  }));

  let authorization;
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async (_url, options) => {
      authorization = options.headers.Authorization;
      return jsonResponse(usagePayload);
    },
  });

  assert.equal(result.status, 'ok');
  assert.equal(authorization, 'Bearer sk-go-row-key');
}));

test('OpenCode Go falls back to auth.json when the credential store cannot be read', async () => withFixture(async dataRoot => {
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(openCodeDbPath(dataRoot), 'not a sqlite database');
  writeFileSync(join(dataRoot, 'auth.json'), JSON.stringify({
    opencode: { type: 'api', key: 'sk-auth-file-key' },
  }));

  let authorization;
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async (_url, options) => {
      authorization = options.headers.Authorization;
      return jsonResponse(usagePayload);
    },
  });

  assert.equal(result.status, 'ok');
  assert.equal(authorization, 'Bearer sk-auth-file-key');
}));

test('OpenCode Go reports missing credentials when neither store holds an OpenCode key', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot, [{ integrationId: 'anthropic', value: { type: 'oauth', access: 'x' } }]);
  writeFileSync(join(dataRoot, 'auth.json'), JSON.stringify({
    anthropic: { type: 'oauth', access: 'must-not-be-read' },
    opencode: { type: 'api', key: '   ' },
  }));

  let called = false;
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async () => { called = true; },
  });

  assert.equal(result.status, 'missing_credentials');
  assert.equal(called, false);
}));

test('OpenCode Go marks a missing subscription with a machine-readable reason', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot);
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async () => jsonResponse({ type: 'error' }, 403),
  });

  // A client can render 「未订阅」 from the reason instead of parsing the message.
  assert.equal(result.status, 'no_data');
  assert.equal(result.emptyReason, 'notEntitled');
}));

test('quota results reject an unknown emptyReason', async () => withFixture(async dataRoot => {
  credentialFixture(dataRoot);
  const result = await fetchOpenCodeGoQuota({
    environment: { VIBE_USAGE_OPENCODE_DIRS: dataRoot },
    home: '/definitely/missing-home',
    fetchImpl: async () => jsonResponse(usagePayload),
  });
  // The healthy path carries no reason at all.
  assert.equal(result.emptyReason, undefined);

  assert.throws(
    () => quotaResult({ id: 'opencode-go', status: 'no_data', emptyReason: 'made-up' }),
    /invalid quota emptyReason/,
  );
}));
