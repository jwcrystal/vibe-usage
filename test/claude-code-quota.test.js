import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  fetchClaudeCodeQuota, findClaudeBinary, parseClaudeOAuthUsage, parseClaudeUsage,
  planLabelFromCredential,
} from '../src/quotas/providers/claude-code.js';

// The OAuth route reads whatever login this machine happens to have, so a test
// that means to exercise the CLI probe must declare a credential-free home and
// an empty Keychain — otherwise it reaches the real Claude account.
function credentialFree(home) {
  return { home, readKeychain: async () => null };
}

function writeCredentialStore(root, credential) {
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: credential }));
  return join(root, '.claude', '.credentials.json');
}

const oauthPayload = {
  five_hour: { utilization: 42, resets_at: '2026-10-03T00:00:00Z' },
  seven_day: { utilization: 61, resets_at: '2026-10-07T00:00:00Z' },
  seven_day_opus: { utilization: 7, resets_at: '2026-10-07T00:00:00Z' },
  seven_day_sonnet: null,
  extra_usage: { is_enabled: false, monthly_limit: 2000, used_credits: 0, decimal_places: 2 },
};

function fakeClaude(root, script) {
  const binary = join(root, 'claude');
  writeFileSync(binary, `#!/usr/bin/env node\n${script}\n`);
  chmodSync(binary, 0o700);
  return binary;
}

const successProtocol = `
let input = '';
process.stdin.on('data', chunk => {
  input += chunk.toString();
  while (input.includes('\\n')) {
    const end = input.indexOf('\\n');
    const line = input.slice(0, end); input = input.slice(end + 1);
    const request = JSON.parse(line);
    const requestId = request.request_id;
    const response = requestId === 'vibe-init'
      ? { request_id: requestId, subtype: 'success', response: {} }
      : { request_id: requestId, subtype: 'success', response: {
          rate_limits_available: true, subscription_type: 'max',
          rate_limits: {
            five_hour: { utilization: 34.5, resets_at: '2026-10-03T00:00:00Z' },
            seven_day: { utilization: 18, resets_at: '2026-10-07T00:00:00Z' },
            seven_day_opus: { utilization: 8, resets_at: '2026-10-07T00:00:00Z' }
          }
        } };
    process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\\n');
  }
});`;

test('extra usage meter carries its dollar pair only when enabled with a cap', () => {
  const result = parseClaudeUsage({
    subscription_type: 'max',
    rate_limits: {
      five_hour: { utilization: 10 },
      extra_usage: { is_enabled: true, used_credits: 12.5, monthly_limit: 35 },
    },
  });
  const extra = result.meters.find((meter) => meter.id === 'extra-usage');
  assert.equal(extra.amountUsed, 12.5);
  assert.equal(extra.amountLimit, 35);

  // Disabled extras stay off the card entirely.
  const off = parseClaudeUsage({
    rate_limits: {
      five_hour: { utilization: 10 },
      extra_usage: { is_enabled: false, used_credits: 1, monthly_limit: 2 },
    },
  });
  assert.equal(off.meters.some((meter) => meter.id === 'extra-usage'), false);
});

test('Claude quota parser emits only allowlisted plan meters', () => {
  const result = parseClaudeUsage({
    subscription_type: 'max',
    account_email: 'private@example.invalid',
    rate_limits: {
      five_hour: { utilization: 20, resets_at: '2026-10-03T00:00:00Z' },
      seven_day: { utilization: 30, resets_at: '2026-10-07T00:00:00Z' },
      seven_day_opus: { utilization: 12 },
    },
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.planLabel, 'Max');
  assert.deepEqual(result.meters.map(meter => meter.id), ['five-hour', 'weekly', 'weekly-opus']);
  assert.equal(JSON.stringify(result).includes('private@example.invalid'), false);
  assert.equal(parseClaudeUsage({ rate_limits_available: false }).emptyReason, 'sessionWithoutPlanLimits');
  assert.equal(parseClaudeUsage({ rate_limits: null }), null);
  assert.equal(parseClaudeUsage({ rate_limits: { five_hour: { utilization: '20' } } }), null);
});

test('Claude quota probe uses inert stdio protocol and discards nonessential output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-quota-'));
  try {
    const binary = fakeClaude(root, successProtocol);
    const result = await fetchClaudeCodeQuota({
      ...credentialFree(root),
      environment: { ...process.env, VIBE_USAGE_CLAUDE_BIN: binary,
        CLAUDECODE: 'nested-session', CLAUDE_CODE_SESSION_ID: 'private-session' },
    });
    assert.equal(result.status, 'ok');
    assert.equal(result.planLabel, 'Max');
    assert.deepEqual(result.meters.map(meter => meter.id), ['five-hour', 'weekly', 'weekly-opus']);
    assert.equal(JSON.stringify(result).includes('private-session'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude quota probe kills a child that ignores SIGTERM and returns a generic error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-quota-timeout-'));
  try {
    const binary = fakeClaude(root, `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`);
    const started = Date.now();
    const result = await fetchClaudeCodeQuota({
      ...credentialFree(root),
      environment: { ...process.env, VIBE_USAGE_CLAUDE_BIN: binary },
      deadlineMs: 40,
      termGraceMs: 60,
    });
    assert.equal(result.status, 'retryable_error');
    assert.ok(Date.now() - started < 2_000);
    assert.doesNotMatch(JSON.stringify(result), /SIGTERM|timeout-quota/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude binary discovery reaches version-manager installs on a minimal PATH', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-discovery-'));
  const minimal = { PATH: '/usr/bin:/bin' };
  const plantBinary = (path) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '#!/bin/sh\n');
    chmodSync(path, 0o700);
  };
  try {
    // A launchd daemon has no node bin dir on PATH, so the tree a version
    // manager installs into is the only place left to look.
    const shim = join(root, '.local', 'share', 'mise', 'shims', 'claude');
    plantBinary(shim);
    assert.equal(findClaudeBinary({ environment: minimal, home: root }), shim);

    // No shim: the per-version install is the fallback, newest first.
    const older = join(root, '.nvm', 'versions', 'node', 'v20.9.0', 'bin', 'claude');
    const newer = join(root, '.nvm', 'versions', 'node', 'v22.1.0', 'bin', 'claude');
    rmSync(join(root, '.local'), { recursive: true, force: true });
    plantBinary(older);
    plantBinary(newer);
    assert.equal(findClaudeBinary({ environment: minimal, home: root }), newer);

    // PATH still wins: the CLI the user actually runs is the one to probe.
    const onPath = join(root, 'pathbin', 'claude');
    plantBinary(onPath);
    assert.equal(findClaudeBinary({
      environment: { ...minimal, PATH: `${join(root, 'pathbin')}:${minimal.PATH}` }, home: root,
    }), onPath);

    // An explicit override outranks everything.
    const override = join(root, 'custom', 'claude');
    plantBinary(override);
    assert.equal(findClaudeBinary({
      environment: { ...minimal, VIBE_USAGE_CLAUDE_BIN: override }, home: root,
    }), override);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('Claude binary discovery reads the Windows PATHEXT forms npm installs', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-windows-'));
  // npm on Windows installs a `.cmd` shim and no extensionless file, and its
  // presence check is file existence — there are no POSIX execute bits.
  const plantWindowsShim = (path) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '@echo off\r\n');
  };
  try {
    const onPath = join(root, 'npm', 'claude.cmd');
    plantWindowsShim(onPath);
    // Windows filesystems are case-insensitive, so `claude.CMD` (the PATHEXT
    // spelling) and `claude.cmd` (the name on disk) are the same file; the
    // comparison ignores case for the same reason Windows does.
    assert.equal(findClaudeBinary({
      environment: { PATH: join(root, 'npm'), PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      home: root,
      platform: 'win32',
    })?.toLowerCase(), onPath.toLowerCase());

    // An unset PATHEXT (service-style minimal environment) still expands the
    // documented defaults instead of falling back to the bare name only.
    assert.equal(findClaudeBinary({
      environment: { PATH: join(root, 'npm') },
      home: root,
      platform: 'win32',
    })?.toLowerCase(), onPath.toLowerCase());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude binary discovery reaches the Claude Desktop builds on every platform', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-desktop-'));
  const minimal = { PATH: '/usr/bin:/bin' };
  const plant = (path, { executable = true } = {}) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '#!/bin/sh\n');
    if (executable) chmodSync(path, 0o700);
    return path;
  };
  const bundle = (version, ...middle) => join('claude.app', ...middle, 'Contents', 'MacOS', 'claude');
  try {
    // macOS keeps Desktop's files under "Application Support", and current
    // builds add a per-build content hash so two builds can coexist. A walk that
    // went straight to <version>/claude.app never reached that second shape: the
    // machine read as "not installed", the probe that refreshes the login never
    // ran, and the card stayed on expired_credentials.
    const macHome = join(root, 'mac');
    const macApps = join(macHome, 'Library', 'Application Support', 'Claude', 'claude-code');
    const macLegacy = plant(join(macApps, '2.0.10', bundle()));
    assert.equal(findClaudeBinary({ environment: minimal, home: macHome, platform: 'darwin' }), macLegacy);
    const macCurrent = plant(join(macApps, '2.1.309', '5af865b9901c', bundle()));
    assert.equal(findClaudeBinary({ environment: minimal, home: macHome, platform: 'darwin' }), macCurrent);

    // Windows keeps them under %APPDATA% and installs a `.exe` leaf — there is
    // no extensionless `claude` and no execute bit to check.
    const winHome = join(root, 'win');
    const appData = join(winHome, 'AppData', 'Roaming');
    const win = plant(join(appData, 'Claude', 'claude-code', '2.1.309', '5af865b9901c', 'claude.exe'),
      { executable: false });
    assert.equal(findClaudeBinary({
      environment: { PATH: 'C:\\Windows', APPDATA: appData }, home: winHome, platform: 'win32',
    }), win);

    // Linux follows XDG_CONFIG_HOME (or ~/.config) and uses the bare name.
    const linuxHome = join(root, 'linux');
    const xdg = join(linuxHome, '.config-custom');
    const linux = plant(join(xdg, 'Claude', 'claude-code', '2.1.309', '5af865b9901c', 'claude'));
    assert.equal(findClaudeBinary({
      environment: { PATH: '/usr/bin:/bin', XDG_CONFIG_HOME: xdg }, home: linuxHome, platform: 'linux',
    }), linux);

    // An explicit override still wins over every discovered build.
    const explicit = plant(join(root, 'override', 'claude'));
    assert.equal(findClaudeBinary({
      environment: { PATH: '/usr/bin:/bin', VIBE_USAGE_CLAUDE_BIN: explicit },
      home: macHome,
      platform: 'darwin',
    }), explicit);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude binary discovery covers the installers\' documented locations', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-installers-'));
  const minimal = { PATH: '/usr/bin:/bin' };
  const plant = (path, { executable = true } = {}) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '#!/bin/sh\n');
    if (executable) chmodSync(path, 0o700);
    return path;
  };
  try {
    // Native installer: everything but the launcher lives under
    // ~/.local/share/claude/versions/<version>/. Replacing ~/.local/bin/claude
    // with a script of your own is explicitly supported, so a missing launcher
    // must not hide an install that is still there.
    const posixHome = join(root, 'posix');
    const native = plant(join(posixHome, '.local', 'share', 'claude', 'versions', '2.1.309', 'claude'));
    assert.equal(findClaudeBinary({ environment: minimal, home: posixHome, platform: 'darwin' }), native);

    // Windows keeps the same tree with a `.exe` leaf. Windows filesystems are
    // case-insensitive and PATHEXT spells `.EXE` in its declared case, so the
    // probe can report `claude.EXE` for a file written as `claude.exe` — the
    // comparison ignores case for the same reason Windows does.
    const winHome = join(root, 'win-native');
    const winNative = plant(
      join(winHome, '.local', 'share', 'claude', 'versions', '2.1.309', 'claude.exe'),
      { executable: false },
    );
    assert.equal(findClaudeBinary({
      environment: { PATH: 'C:\\Windows' }, home: winHome, platform: 'win32',
    })?.toLowerCase(), winNative.toLowerCase());

    // npm's global prefix is not always on a GUI app's PATH, and on Windows it
    // holds a `.cmd` shim rather than a binary.
    const npmHome = join(root, 'win-npm');
    const appData = join(npmHome, 'AppData', 'Roaming');
    const npmShim = plant(join(appData, 'npm', 'claude.cmd'), { executable: false });
    assert.equal(findClaudeBinary({
      environment: { PATH: 'C:\\Windows', APPDATA: appData }, home: npmHome, platform: 'win32',
    })?.toLowerCase(), npmShim.toLowerCase());

    // mise's Windows shims live in %LOCALAPPDATA%\mise\shims, not the POSIX tree.
    const miseHome = join(root, 'win-mise');
    const localAppData = join(miseHome, 'AppData', 'Local');
    const miseShim = plant(join(localAppData, 'mise', 'shims', 'claude.exe'), { executable: false });
    assert.equal(findClaudeBinary({
      environment: { PATH: 'C:\\Windows', LOCALAPPDATA: localAppData }, home: miseHome, platform: 'win32',
    })?.toLowerCase(), miseShim.toLowerCase());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude OAuth parser reads top-level windows and the money unit the payload declares', () => {
  const result = parseClaudeOAuthUsage(oauthPayload,
    { plan: 'Pro', now: new Date('2026-10-02T00:00:00Z') });
  assert.equal(result.status, 'ok');
  assert.equal(result.planLabel, 'Pro');
  assert.deepEqual(result.meters.map(meter => meter.id), ['five-hour', 'weekly', 'weekly-opus']);

  // Minor units: 1250 of a 2000 limit is $12.50 of $20.00, not $1250 of $2000.
  const withExtra = parseClaudeOAuthUsage({
    five_hour: { utilization: 1 },
    extra_usage: { is_enabled: true, used_credits: 1250, monthly_limit: 2000, decimal_places: 2 },
  }, { now: new Date('2026-10-02T00:00:00Z') });
  const extra = withExtra.meters.find(meter => meter.id === 'extra-usage');
  assert.equal(extra.amountUsed, 12.5);
  assert.equal(extra.amountLimit, 20);

  // An undeclared unit is unknowable, so the block is dropped rather than guessed.
  const undeclared = parseClaudeOAuthUsage({
    five_hour: { utilization: 1 },
    extra_usage: { is_enabled: true, used_credits: 1250, monthly_limit: 2000 },
  }, { now: new Date('2026-10-02T00:00:00Z') });
  assert.equal(undeclared.meters.some(meter => meter.id === 'extra-usage'), false);

  // No window at all is a definitive answer about the account, not a parse failure.
  const windowless = parseClaudeOAuthUsage({ seven_day_sonnet: null },
    { plan: 'Max', now: new Date('2026-10-02T00:00:00Z') });
  assert.equal(windowless.status, 'no_data');
  assert.equal(windowless.emptyReason, 'noWindow');
  assert.equal(windowless.planLabel, 'Max');
  assert.equal(parseClaudeOAuthUsage({ five_hour: { utilization: '42' } }), null);
});

test('Claude plan label prefers the subscription type and names the Max tiers', () => {
  assert.equal(planLabelFromCredential({ subscriptionType: 'max' }), 'Max');
  assert.equal(planLabelFromCredential({
    subscriptionType: 'pro', rateLimitTier: 'default_claude_max_20x',
  }), 'Pro');
  assert.equal(planLabelFromCredential({ rateLimitTier: 'default_claude_max_5x' }), 'Max 5x');
  assert.equal(planLabelFromCredential({ rateLimitTier: 'default_claude_max_20x' }), 'Max 20x');
  assert.equal(planLabelFromCredential({ rateLimitTier: 'default_claude_ai' }), 'Pro');
  assert.equal(planLabelFromCredential({}), undefined);
});

test('Claude quota prefers the OAuth route, spawns nothing, and writes nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-oauth-'));
  try {
    const store = writeCredentialStore(root, {
      accessToken: 'sk-ant-oat01-private-token',
      subscriptionType: 'pro',
      rateLimitTier: 'default_claude_ai',
      expiresAt: Date.parse('2026-10-20T00:00:00Z'),
    });
    const before = readFileSync(store, 'utf8');
    let request;
    let spawned = false;
    const result = await fetchClaudeCodeQuota({
      environment: {},
      home: root,
      now: new Date('2026-10-14T00:00:00Z'),
      readKeychain: async () => null,
      spawnImpl: () => { spawned = true; throw new Error('the CLI must not be spawned'); },
      fetchImpl: async (url, init) => {
        request = { url, init };
        return { ok: true, status: 200, json: async () => oauthPayload };
      },
    });
    assert.equal(spawned, false);
    assert.equal(result.status, 'ok');
    assert.equal(result.planLabel, 'Pro');
    assert.deepEqual(result.meters.map(meter => meter.id), ['five-hour', 'weekly', 'weekly-opus']);
    assert.equal(request.url, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
    assert.match(request.init.headers['User-Agent'], /^claude-cli\/\d+\.\d+\.\d+ \(external, cli\)$/);
    assert.equal(request.init.headers.Authorization, 'Bearer sk-ant-oat01-private-token');
    // A quota read is read-only: the credential store is byte-identical after.
    assert.equal(readFileSync(store, 'utf8'), before);
    assert.equal(JSON.stringify(result).includes('sk-ant-oat01-private-token'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an expired Claude login is reported instead of refreshed, and the CLI can recover it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-expired-'));
  try {
    writeCredentialStore(root, {
      accessToken: 'sk-ant-oat01-stale-token',
      subscriptionType: 'pro',
      expiresAt: Date.parse('2026-10-01T00:00:00Z'),
    });
    let fetched = false;
    const refused = async () => { fetched = true; return { ok: true, status: 200, json: async () => oauthPayload }; };

    const expired = await fetchClaudeCodeQuota({
      environment: {},
      ...credentialFree(root),
      now: new Date('2026-10-14T00:00:00Z'),
      fetchImpl: refused,
    });
    assert.equal(fetched, false, 'an expired login is never sent to the endpoint');
    assert.equal(expired.status, 'expired_credentials');
    assert.equal(expired.planLabel, 'Pro');

    // Refreshing is the tool's job: a working probe still answers through the
    // login it owns.
    const binary = fakeClaude(root, successProtocol);
    const recovered = await fetchClaudeCodeQuota({
      environment: { ...process.env, VIBE_USAGE_CLAUDE_BIN: binary },
      ...credentialFree(root),
      now: new Date('2026-10-14T00:00:00Z'),
      fetchImpl: refused,
    });
    assert.equal(recovered.status, 'ok');
    assert.equal(recovered.planLabel, 'Max');
    assert.deepEqual(recovered.meters.map(meter => meter.id),
      ['five-hour', 'weekly', 'weekly-opus']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a credential record with no access token reads as a dead login, not a missing install', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-dead-login-'));
  try {
    // Measured on macOS 2026-11-01: a revoked Claude Code login leaves the
    // record, its plan, and an empty token behind in the Keychain. The plan is
    // the whole point — the subscription is still live, so the card must not
    // say nothing is configured here.
    writeCredentialStore(root, {
      accessToken: '', refreshToken: '', expiresAt: 0,
      subscriptionType: 'pro', rateLimitTier: 'default_claude_ai',
    });
    let fetched = false;
    const refused = async () => { fetched = true; return { ok: true, status: 200, json: async () => oauthPayload }; };

    const dead = await fetchClaudeCodeQuota({
      environment: {},
      ...credentialFree(root),
      now: new Date('2026-11-02T00:00:00Z'),
      fetchImpl: refused,
    });
    assert.equal(fetched, false, 'a token-less login is never sent to the endpoint');
    assert.equal(dead.status, 'expired_credentials');
    assert.equal(dead.planLabel, 'Pro');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a rejected or unreachable Claude usage endpoint keeps an actionable status', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-oauth-error-'));
  try {
    writeCredentialStore(root, {
      accessToken: 'sk-ant-oat01-private-token',
      subscriptionType: 'pro',
      expiresAt: Date.parse('2026-10-20T00:00:00Z'),
    });
    const base = {
      environment: {}, ...credentialFree(root), now: new Date('2026-10-14T00:00:00Z'),
    };

    const rejected = await fetchClaudeCodeQuota({
      ...base, fetchImpl: async () => ({ ok: false, status: 401 }),
    });
    assert.equal(rejected.status, 'unauthorized');
    assert.equal(rejected.planLabel, 'Pro');

    const offline = await fetchClaudeCodeQuota({
      ...base, fetchImpl: async () => { throw new Error('offline'); },
    });
    assert.equal(offline.status, 'retryable_error');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Mirrors the measured behaviour of the real binary: with USER unset it answers
// `rate_limits_available: false` for an account that does have plan limits.
const userSensitiveProtocol = `
const NL = String.fromCharCode(10);
let input = '';
process.stdin.on('data', chunk => {
  input += chunk.toString();
  while (input.includes(NL)) {
    const line = input.slice(0, input.indexOf(NL));
    input = input.slice(input.indexOf(NL) + 1);
    const request = JSON.parse(line);
    const requestId = request.request_id;
    const response = requestId === 'vibe-init'
      ? { request_id: requestId, subtype: 'success', response: {} }
      : { request_id: requestId, subtype: 'success', response: process.env.USER
          ? { rate_limits_available: true, subscription_type: 'max',
              rate_limits: { five_hour: { utilization: 5 } } }
          : { rate_limits_available: false } };
    process.stdout.write(JSON.stringify({ type: 'control_response', response }) + NL);
  }
});`;

test('the CLI probe supplies USER when the service environment omits it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-user-'));
  try {
    const binary = fakeClaude(root, userSensitiveProtocol);
    // A launchd job, a container, or any stripped parent can have no USER; the
    // probe must not silently degrade to "no plan limits" there.
    const stripped = await fetchClaudeCodeQuota({
      ...credentialFree(root),
      environment: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        VIBE_USAGE_CLAUDE_BIN: binary },
      now: new Date('2026-10-14T00:00:00Z'),
    });
    assert.equal(stripped.status, 'ok');
    assert.equal(stripped.planLabel, 'Max');
    assert.deepEqual(stripped.meters.map(meter => meter.id), ['five-hour']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Measured on 2026-11-11 against Claude Code 2.1.321: the probe reports the
// windows twice now, and the array is where a model-scoped carve-out lives.
const measuredLimits = [
  { kind: 'session', group: 'session', percent: 100,
    resets_at: '2026-11-11T06:50:00Z', severity: 'critical', is_active: true, scope: null },
  { kind: 'weekly_all', group: 'weekly', percent: 97,
    resets_at: '2026-11-12T15:00:00Z', severity: 'critical', is_active: false, scope: null },
  { kind: 'weekly_scoped', group: 'weekly', percent: 65,
    resets_at: '2026-11-12T15:00:00Z', severity: 'normal', is_active: false,
    scope: { model: { display_name: 'Fable', id: null }, surface: null } },
];

test('the limits array names the model-scoped weekly window the flat keys cannot', () => {
  const now = new Date('2026-11-11T06:00:00Z');
  const result = parseClaudeUsage({
    subscription_type: 'pro',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 100, resets_at: '2026-11-11T06:50:00Z' },
      seven_day: { utilization: 97, resets_at: '2026-11-12T15:00:00Z' },
      limits: measuredLimits,
    },
  }, now);
  assert.equal(result.status, 'ok');
  // One row per window: the array wins over the flat keys instead of doubling them.
  assert.deepEqual(result.meters.map(meter => meter.id),
    ['five-hour', 'weekly', 'weekly-scoped-fable']);
  const fable = result.meters[2];
  assert.equal(fable.label, '7d Fable');
  assert.equal(fable.utilization, 65);
  assert.equal(fable.windowSeconds, 7 * 86400);
  assert.equal(fable.resetsAt, '2026-11-12T15:00:00.000Z');

  // The all-models scope is the plain weekly window in disguise.
  const allModels = parseClaudeUsage({
    rate_limits: {
      limits: [...measuredLimits, { kind: 'weekly_scoped', group: 'weekly', percent: 40,
        scope: { model: { display_name: 'All models', id: null } } }],
    },
  }, now);
  assert.deepEqual(allModels.meters.map(meter => meter.id),
    ['five-hour', 'weekly', 'weekly-scoped-fable']);

  // A model-scoped account has a limit to report even with no 5h or 7d row.
  const scopedOnly = parseClaudeOAuthUsage({ limits: [measuredLimits[2]] }, { plan: 'Pro', now });
  assert.equal(scopedOnly.status, 'ok');
  assert.deepEqual(scopedOnly.meters.map(meter => meter.id), ['weekly-scoped-fable']);
  assert.equal(parseClaudeOAuthUsage({ limits: [] }, { plan: 'Pro', now }).emptyReason, 'noWindow');
});

test('an older build reports scoped windows through model_scoped only', () => {
  const now = new Date('2026-11-11T06:00:00Z');
  const legacy = parseClaudeUsage({
    rate_limits: {
      five_hour: { utilization: 12 },
      model_scoped: [{ display_name: 'Opus', utilization: 33, resets_at: '2026-11-12T15:00:00Z' }],
    },
  }, now);
  assert.deepEqual(legacy.meters.map(meter => meter.id), ['five-hour', 'weekly-scoped-opus']);
  assert.equal(legacy.meters[1].label, '7d Opus');

  // Both shapes at once must not publish the same model twice.
  const both = parseClaudeUsage({
    rate_limits: {
      limits: [measuredLimits[2]],
      model_scoped: [{ display_name: 'Fable', utilization: 65 }],
    },
  }, now);
  assert.deepEqual(both.meters.map(meter => meter.id), ['weekly-scoped-fable']);
});

test('the spend block supersedes extra usage, including when it is switched off', () => {
  const now = new Date('2026-11-11T06:00:00Z');
  const enabled = parseClaudeUsage({
    subscription_type: 'pro',
    rate_limits: {
      limits: [measuredLimits[0]],
      spend: {
        used: { amount_minor: 1250, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 2000, currency: 'USD', exponent: 2 },
        percent: 62.5,
        enabled: true,
      },
      extra_usage: { is_enabled: true, used_credits: 1, monthly_limit: 100 },
    },
  }, now);
  const extra = enabled.meters.find(meter => meter.id === 'extra-usage');
  // $12.50 of $20.00, and the payload's own percentage wins over a recomputed one.
  assert.equal(extra.amountUsed, 12.5);
  assert.equal(extra.amountLimit, 20);
  assert.equal(extra.utilization, 62.5);

  // Measured today: spend is disabled with out_of_credits while the legacy block
  // still claims a cap. A disabled budget has no bar to draw, so it is dropped
  // rather than published as 0% of a limit the account cannot spend.
  const disabled = parseClaudeUsage({
    rate_limits: {
      limits: [measuredLimits[0]],
      spend: {
        used: { amount_minor: 0, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 2000, currency: 'USD', exponent: 2 },
        percent: 0,
        enabled: false,
        disabled_reason: 'out_of_credits',
      },
      extra_usage: { is_enabled: true, used_credits: 0, monthly_limit: 2000 },
    },
  }, now);
  assert.equal(disabled.meters.some(meter => meter.id === 'extra-usage'), false);

  // Without a spend block the legacy block is still the answer.
  const legacy = parseClaudeUsage({
    rate_limits: {
      five_hour: { utilization: 5 },
      extra_usage: { is_enabled: true, used_credits: 12.5, monthly_limit: 35 },
    },
  }, now);
  assert.equal(legacy.meters.find(meter => meter.id === 'extra-usage').amountLimit, 35);

  // A non-USD amount cannot be printed with the card's dollar sign.
  const foreign = parseClaudeUsage({
    rate_limits: {
      five_hour: { utilization: 5 },
      spend: {
        used: { amount_minor: 100, currency: 'EUR', exponent: 2 },
        limit: { amount_minor: 2000, currency: 'EUR', exponent: 2 },
        percent: 5,
        enabled: true,
      },
    },
  }, now);
  const foreignExtra = foreign.meters.find(meter => meter.id === 'extra-usage');
  assert.equal(foreignExtra.amountUsed, undefined);
  assert.equal(foreignExtra.utilization, 5);
});

test('reset credits count only the resets a grant can still give', () => {
  const now = new Date('2026-11-11T00:00:00Z');
  const result = parseClaudeOAuthUsage({
    five_hour: { utilization: 10 },
    cedar_ember: {
      eligible: true,
      grants: [
        { resets_left: 2, resets_total: 2, starts_at: '2026-11-01T00:00:00Z',
          ends_at: '2026-12-01T00:00:00Z', paused: false },
        { resets_left: 1, ends_at: '2026-10-01T00:00:00Z', paused: false }, // expired
        { resets_left: 1, ends_at: '2026-12-01T00:00:00Z', paused: true }, // paused
        { resets_left: 0, ends_at: '2026-12-01T00:00:00Z', paused: false }, // spent
        { resets_left: 1, starts_at: '2026-12-05T00:00:00Z',
          ends_at: '2026-12-09T00:00:00Z', paused: false }, // not started
        { resets_left: '1', ends_at: '2026-12-01T00:00:00Z', paused: false }, // malformed
      ],
    },
  }, { plan: 'Pro', now });
  assert.equal(result.resetCredits, 2);
  assert.deepEqual(result.resetCreditsAt,
    ['2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z']);

  // Nothing eligible is the same as no inventory at all.
  assert.equal(parseClaudeOAuthUsage({
    five_hour: { utilization: 10 },
    cedar_ember: { eligible: false,
      grants: [{ resets_left: 1, ends_at: '2026-12-01T00:00:00Z', paused: false }] },
  }, { plan: 'Pro', now }).resetCredits, undefined);

  // Measured: the endpoint answers a caller whose CLI version is too old with
  // `eligible: false, ineligible_reason: "cli_version"` and no grants — the same
  // shape as an account holding none, which is why the User-Agent version matters.
  assert.equal(parseClaudeOAuthUsage({
    five_hour: { utilization: 10 },
    cedar_ember: { eligible: false, ineligible_reason: 'cli_version', grants: [] },
  }, { plan: 'Pro', now }).resetCredits, undefined);

  // The schema publishes at most eight dates; a larger inventory is cut there.
  const many = parseClaudeOAuthUsage({
    five_hour: { utilization: 10 },
    cedar_ember: { eligible: true,
      grants: [{ resets_left: 20, ends_at: '2026-12-01T00:00:00Z', paused: false }] },
  }, { plan: 'Pro', now });
  assert.equal(many.resetCredits, 8);
  assert.equal(many.resetCreditsAt.length, 8);
});

test('the reset-credit query is optional and a rejection still yields the quota', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-cedar-'));
  try {
    writeCredentialStore(root, {
      accessToken: 'test-token',
      subscriptionType: 'pro',
      expiresAt: Date.parse('2026-12-01T00:00:00Z'),
    });
    const urls = [];
    const result = await fetchClaudeCodeQuota({
      environment: {}, ...credentialFree(root),
      now: new Date('2026-11-11T00:00:00Z'),
      fetchImpl: async (url) => {
        urls.push(url);
        if (urls.length === 1) return { ok: false, status: 400 };
        return { ok: true, status: 200, json: async () => oauthPayload };
      },
    });
    assert.deepEqual(urls, [
      'https://api.anthropic.com/api/oauth/usage?cedar_ember=1',
      'https://api.anthropic.com/api/oauth/usage',
    ]);
    assert.equal(result.status, 'ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the usage request names the installed CLI version, symlink or not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-ua-'));
  try {
    writeCredentialStore(root, {
      accessToken: 'test-token',
      subscriptionType: 'pro',
      expiresAt: Date.parse('2026-12-01T00:00:00Z'),
    });
    const snapshot = async (env) => {
      let userAgent = null;
      const result = await fetchClaudeCodeQuota({
        environment: env, ...credentialFree(root),
        now: new Date('2026-11-11T00:00:00Z'),
        fetchImpl: async (_url, init) => {
          userAgent = init.headers['User-Agent'];
          return { ok: true, status: 200, json: async () => oauthPayload };
        },
      });
      assert.equal(result.status, 'ok');
      return userAgent;
    };

    // The official installer keeps the version in the path.
    const direct = join(root, 'versions', '2.1.321', 'claude');
    mkdirSync(dirname(direct), { recursive: true });
    writeFileSync(direct, '#!/bin/sh\n');
    chmodSync(direct, 0o700);
    assert.equal(await snapshot({ VIBE_USAGE_CLAUDE_BIN: direct }),
      'claude-cli/2.1.321 (external, cli)');

    // …and a stable symlink on PATH hides it, so the link is resolved first.
    // This is the measured shape: ~/.local/bin/claude → ~/.local/share/claude/
    // versions/2.1.321, where an unresolved path reads as the fallback version
    // and the inventory endpoint then answers `ineligible_reason: cli_version`.
    const link = join(root, 'bin', 'claude');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(direct, link);
    assert.equal(await snapshot({ VIBE_USAGE_CLAUDE_BIN: link }),
      'claude-cli/2.1.321 (external, cli)');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a rate-limited OAuth read waits out Retry-After instead of retrying', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-429-'));
  try {
    writeCredentialStore(root, {
      accessToken: 'test-token',
      subscriptionType: 'pro',
      expiresAt: Date.parse('2026-12-01T00:00:00Z'),
    });
    const base = {
      environment: {}, ...credentialFree(root),
      now: new Date('2026-11-11T00:00:00Z'),
    };
    let calls = 0;
    const limited = await fetchClaudeCodeQuota({
      ...base,
      fetchImpl: async () => {
        calls += 1;
        return { ok: false, status: 429, headers: { get: () => '120' } };
      },
    });
    assert.equal(limited.status, 'retryable_error');
    assert.match(limited.message, /rate limited/);

    // Same login, same minute: the named wait is honoured instead of hammered.
    const again = await fetchClaudeCodeQuota({
      ...base,
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => oauthPayload };
      },
    });
    assert.equal(calls, 1);
    assert.equal(again.status, 'retryable_error');
    assert.match(again.message, /until 2026-11-11T00:02:00\.000Z/);

    // Another login is not held by this one's pause.
    writeCredentialStore(root, {
      accessToken: 'other-token',
      subscriptionType: 'pro',
      expiresAt: Date.parse('2026-12-01T00:00:00Z'),
    });
    const other = await fetchClaudeCodeQuota({
      ...base,
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => oauthPayload };
      },
    });
    assert.equal(calls, 2);
    assert.equal(other.status, 'ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the CLI probe carries the reset credits the OAuth route last saw', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-claude-reset-carry-'));
  try {
    writeCredentialStore(root, {
      accessToken: 'test-token',
      subscriptionType: 'pro',
      expiresAt: Date.parse('2027-01-01T00:00:00Z'),
    });
    const environment = { VIBE_USAGE_QUOTA_CACHE_DIR: root };
    const inventory = {
      ...oauthPayload,
      cedar_ember: { eligible: true, grants: [{
        resets_left: 1, starts_at: '2026-11-01T00:00:00Z',
        ends_at: '2026-12-10T00:00:00Z', paused: false,
      }] },
    };
    const oauth = json => async () => ({ ok: true, status: 200, json: async () => json });
    const offline = async () => { throw new Error('synthetic offline'); };
    const binary = fakeClaude(root, successProtocol);
    const probeEnvironment = { ...process.env, VIBE_USAGE_QUOTA_CACHE_DIR: root,
      VIBE_USAGE_CLAUDE_BIN: binary };

    const first = await fetchClaudeCodeQuota({
      environment, ...credentialFree(root), now: new Date('2026-11-11T00:00:00Z'),
      fetchImpl: oauth(inventory),
    });
    assert.equal(first.resetCredits, 1);

    const probed = await fetchClaudeCodeQuota({
      environment: probeEnvironment, ...credentialFree(root),
      now: new Date('2026-11-12T00:00:00Z'), fetchImpl: offline,
    });
    assert.equal(probed.status, 'ok');
    assert.equal(probed.resetCredits, 1);
    assert.deepEqual(probed.resetCreditsAt, ['2026-12-10T00:00:00.000Z']);

    // An ineligible answer means the inventory could not be read, not that it
    // is empty: the remembered grant must survive it.
    await fetchClaudeCodeQuota({
      environment, ...credentialFree(root), now: new Date('2026-11-13T00:00:00Z'),
      fetchImpl: oauth({ ...oauthPayload, cedar_ember: { eligible: false, grants: [] } }),
    });
    const ineligible = await fetchClaudeCodeQuota({
      environment: probeEnvironment, ...credentialFree(root),
      now: new Date('2026-11-13T01:00:00Z'), fetchImpl: offline,
    });
    assert.equal(ineligible.resetCredits, 1);

    // Past the grant's expiry nothing is carried, even while the record exists.
    const expired = await fetchClaudeCodeQuota({
      environment: probeEnvironment, ...credentialFree(root),
      now: new Date('2026-12-11T00:00:00Z'), fetchImpl: offline,
    });
    assert.equal(expired.status, 'ok');
    assert.equal(expired.resetCredits, undefined);

    // An eligible read that reports no grants is authoritative and clears it.
    await fetchClaudeCodeQuota({
      environment, ...credentialFree(root), now: new Date('2026-12-11T00:00:00Z'),
      fetchImpl: oauth({ ...oauthPayload, cedar_ember: { eligible: true, grants: [] } }),
    });
    const cleared = await fetchClaudeCodeQuota({
      environment: probeEnvironment, ...credentialFree(root),
      now: new Date('2026-12-11T01:00:00Z'), fetchImpl: offline,
    });
    assert.equal(cleared.resetCredits, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
