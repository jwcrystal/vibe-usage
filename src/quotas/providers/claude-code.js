import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { findExecutableInDirectories, isExecutable, pathDelimiter } from '../executables.js';
import { blockedUntil, cooldownKey, recordRateLimit, recordSuccess } from '../cooldown.js';
import { loadResetCredits, quotaCacheScope, rememberResetCredits } from '../cache.js';
import { quotaResult } from '../schema.js';
import { claudeDesktopDataDirs } from '../../claude-roots.js';

const PRODUCT_ID = 'claude-code';
const DEADLINE_MS = 25_000;
const TERM_GRACE_MS = 1_000;
const MAX_STDOUT_BYTES = 1024 * 1024;
const PROCESS_ARGUMENTS = [
  '--print', '--safe-mode', '--no-session-persistence', '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}', '--tools', '',
  '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
  '--settings', '{"env":{"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":""}}',
];
// The OAuth route is the preferred one: a single GET against the endpoint
// Claude Code's own login already authorises. It spawns nothing, writes nothing
// into ~/.claude, and cannot consume the window it reports. The CLI probe stays
// as the fallback for logins only the tool can reach.
const OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
// The query asks for the optional reset-credit inventory only; see
// requestOAuthUsage for why a rejection of it must not cost the whole read.
const OAUTH_RESET_CREDITS_QUERY = '?cedar_ember=1';
const OAUTH_BETA = 'oauth-2025-04-20';
const OAUTH_TIMEOUT_MS = 10_000;
// The version the endpoint falls back to when the install path carries none;
// the payload shape has not changed under it since the probe was measured.
const CLAUDE_USER_AGENT_VERSION = '2.1.0';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const KEYCHAIN_TIMEOUT_MS = 2_000;
const WINDOW_DEFINITIONS = [
  ['five_hour', 'five-hour', '5h', 5 * 3600],
  ['seven_day', 'weekly', '7d', 7 * 86400],
  ['seven_day_opus', 'weekly-opus', '7d Opus', 7 * 86400],
  ['seven_day_sonnet', 'weekly-sonnet', '7d Sonnet', 7 * 86400],
];

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isoDate(value) {
  if (typeof value !== 'string' || !value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function planLabel(value) {
  if (typeof value !== 'string') return undefined;
  const plans = { pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise', free: 'Free' };
  return plans[value.toLowerCase()];
}

// The fallback when a credential omits `subscriptionType`. The Max tiers carry
// a usage multiplier that the plain subscription type hides, so they are
// labelled explicitly (the same "Max 5x" / "Max 20x" shape CodexBar prints).
const RATE_LIMIT_TIERS = {
  default_claude_max_5x: 'Max 5x',
  default_claude_max_20x: 'Max 20x',
  default_claude_max: 'Max',
  default_claude_pro: 'Pro',
  default_claude_ai: 'Pro',
  default_claude_team: 'Team',
  default_claude_enterprise: 'Enterprise',
};

export function planLabelFromCredential(credential) {
  if (!record(credential)) return undefined;
  const fromSubscription = planLabel(credential.subscriptionType);
  if (fromSubscription) return fromSubscription;
  const tier = typeof credential.rateLimitTier === 'string'
    ? credential.rateLimitTier.trim().toLowerCase() : '';
  return RATE_LIMIT_TIERS[tier];
}

const SESSION_SECONDS = 5 * 3600;
const WEEK_SECONDS = 7 * 86400;
// The schema publishes at most eight reset dates; a grant past that is counted
// but cannot be dated, so the extra inventory is dropped whole.
const RESET_CREDIT_LIMIT = 8;

// A scoped window is a carve-out of the weekly pool for one model (Claude's
// promotional windows name it in `scope.model.display_name`), and the meter
// list has no field to carry the name, so it rides in the id.
function slug(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// A scope that names every model is the plain weekly window in disguise;
// publishing it next to `7d` would show one number twice.
function scopeCoversEveryModel(model) {
  const id = typeof model?.id === 'string' ? slug(model.id) : '';
  const name = typeof model?.display_name === 'string' ? slug(model.display_name) : '';
  if (name === 'all-models') return true;
  return id === 'all-models' || id.endsWith('-all-models');
}

// Claude reports its windows twice: the flat `five_hour` / `seven_day` keys
// older builds only knew, and a `limits` array that also carries the
// model-scoped weekly windows (`weekly_scoped`). The array is the authority
// where it speaks and the flat keys fill in what it does not name, because one
// new kind in the array must never blank a working card.
function limitMeters(container, now) {
  const meters = [];
  const push = (id, label, utilization, resetsAt, windowSeconds) => {
    if (meters.some(meter => meter.id === id)) return;
    meters.push({ id, label, utilization,
      ...(resetsAt ? { resetsAt } : {}),
      ...(resetsAt && new Date(resetsAt) > now ? { windowSeconds } : {}),
    });
  };
  if (Array.isArray(container.limits)) {
    for (const entry of container.limits) {
      if (!record(entry)) continue;
      const utilization = number(entry.percent);
      if (utilization === null || utilization < 0 || utilization > 100) continue;
      const resetsAt = isoDate(entry.resets_at);
      if (entry.kind === 'session') {
        push('five-hour', '5h', utilization, resetsAt, SESSION_SECONDS);
      } else if (entry.kind === 'weekly_all') {
        push('weekly', '7d', utilization, resetsAt, WEEK_SECONDS);
      } else if (entry.kind === 'weekly_scoped') {
        const model = record(entry.scope) && record(entry.scope.model) ? entry.scope.model : null;
        const name = typeof model?.display_name === 'string' ? model.display_name.trim() : '';
        const id = `weekly-scoped-${slug(name)}`;
        if (!name || id === 'weekly-scoped-' || scopeCoversEveryModel(model)) continue;
        push(id, `7d ${name}`, utilization, resetsAt, WEEK_SECONDS);
      }
    }
  }
  // Builds that predate `limits` reported the model windows in `model_scoped`
  // instead. Only consulted when the array named none, so an account that has
  // both never shows one window twice.
  if (!meters.some(meter => meter.id.startsWith('weekly-scoped-'))) {
    for (const entry of Array.isArray(container.model_scoped) ? container.model_scoped : []) {
      if (!record(entry)) continue;
      const utilization = number(entry.utilization);
      const name = typeof entry.display_name === 'string' ? entry.display_name.trim() : '';
      if (utilization === null || utilization < 0 || utilization > 100 || !name) continue;
      const id = `weekly-scoped-${slug(name)}`;
      if (id === 'weekly-scoped-') continue;
      push(id, `7d ${name}`, utilization, isoDate(entry.resets_at), WEEK_SECONDS);
    }
  }
  return meters;
}

// Both routes report the same windows; only the container differs (the CLI
// nests them under `rate_limits`, the OAuth payload does not). A flat key that
// is present but malformed rejects the whole payload rather than publishing a
// half-read one.
function windowMeters(container, now) {
  const meters = limitMeters(container, now);
  for (const [key, id, label, windowSeconds] of WINDOW_DEFINITIONS) {
    if (meters.some(meter => meter.id === id)) continue;
    const raw = container[key];
    if (raw === undefined || raw === null) continue;
    if (!record(raw)) return null;
    const utilization = number(raw.utilization);
    if (utilization === null || utilization < 0 || utilization > 100) return null;
    const resetsAt = isoDate(raw.resets_at);
    meters.push({ id, label, utilization,
      ...(resetsAt ? { resetsAt } : {}),
      ...(resetsAt && new Date(resetsAt) > now ? { windowSeconds } : {}),
    });
  }
  return meters;
}

function malformedExtraUsage(raw) {
  return raw !== undefined && raw !== null
    && (!record(raw) || typeof raw.is_enabled !== 'boolean');
}

// `scale` converts the payload's own money unit into the dollars the card
// renders: the CLI payload is already in dollars, the OAuth payload is in minor
// units.
function extraUsageMeter(raw, scale = 1) {
  if (!record(raw) || raw.is_enabled !== true) return null;
  const used = number(raw.used_credits);
  const limit = number(raw.monthly_limit);
  if (used === null || limit === null || limit <= 0) return null;
  const amountUsed = used / scale;
  const amountLimit = limit / scale;
  return { id: 'extra-usage', label: 'Extra',
    utilization: Math.max(0, Math.min(100, amountUsed / amountLimit * 100)),
    amountUsed, amountLimit };
}

// A money amount that declares its own unit (`amount_minor` of 10^`exponent`).
// An undeclared unit is unknowable and a wrong figure is worse than none, so
// only the percentage survives such a block.
function money(raw) {
  if (!record(raw)) return null;
  if (typeof raw.currency === 'string' && raw.currency.trim().toUpperCase() !== 'USD') return null;
  const amount = number(raw.amount_minor);
  const exponent = number(raw.exponent);
  if (amount === null || exponent === null) return null;
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 6) return null;
  return amount / 10 ** exponent;
}

// `spend` supersedes `extra_usage`: it carries `percent` and a declared unit in
// the payload itself. Only an enabled block becomes a meter — the card's meter
// shape has no "unavailable" state, and a 0% bar would claim budget the account
// cannot spend.
function spendMeter(raw) {
  if (!record(raw) || raw.enabled !== true) return null;
  const used = money(raw.used);
  const limit = money(raw.limit);
  const percent = number(raw.percent);
  const utilization = percent !== null && percent >= 0 && percent <= 100
    ? percent
    : (used !== null && limit !== null && limit > 0 ? used / limit * 100 : null);
  if (utilization === null) return null;
  const meter = { id: 'extra-usage', label: 'Extra',
    utilization: Math.max(0, Math.min(100, utilization)) };
  if (used !== null && limit !== null && limit > 0) {
    meter.amountUsed = used;
    meter.amountLimit = limit;
  }
  return meter;
}

function creditBound(raw) {
  if (raw === undefined || raw === null) return { readable: true, date: null };
  const iso = isoDate(raw);
  return iso === null
    ? { readable: false, date: null }
    : { readable: true, date: new Date(iso) };
}

// Claude Settings > Usage hands out free "limit resets", and the usage payload
// reports them under `cedar_ember`. Only the count and the expiry are read: a
// grant is a redemption handle, and a handle never enters a snapshot that is
// cached and uploaded. Paused, spent, not yet started and expired grants offer
// nothing, so they are left out.
function resetCredits(raw, now) {
  if (!record(raw) || raw.eligible !== true || !Array.isArray(raw.grants)) return null;
  const expirations = [];
  for (const grant of raw.grants) {
    if (!record(grant) || grant.paused !== false) continue;
    const resetsLeft = number(grant.resets_left);
    if (resetsLeft === null || !Number.isInteger(resetsLeft) || resetsLeft <= 0) continue;
    const startsAt = creditBound(grant.starts_at);
    const endsAt = creditBound(grant.ends_at);
    // A bound that cannot be read is malformed, never unbounded.
    if (!startsAt.readable || !endsAt.readable) continue;
    if (startsAt.date && startsAt.date > now) continue;
    if (endsAt.date && endsAt.date <= now) continue;
    for (let left = 0; left < resetsLeft && expirations.length < RESET_CREDIT_LIMIT; left += 1) {
      expirations.push(endsAt.date ? endsAt.date.toISOString() : null);
    }
  }
  if (!expirations.length) return null;
  return {
    resetCredits: expirations.length,
    resetCreditsAt: expirations.filter(Boolean).sort(),
  };
}

export function parseClaudeUsage(payload, now = new Date()) {
  if (!record(payload)) return null;
  if (payload.rate_limits_available === false) {
    return quotaResult({ id: PRODUCT_ID, status: 'no_data', meters: [],
      emptyReason: 'sessionWithoutPlanLimits', planLabel: planLabel(payload.subscription_type),
      fetchedAt: now, dataAsOf: now });
  }
  if (!record(payload.rate_limits)) return null;
  const limits = payload.rate_limits;
  const meters = windowMeters(limits, now);
  if (!meters) return null;
  if (!meters.length) return null;
  if (malformedExtraUsage(limits.extra_usage)) return null;
  // A `spend` block is authoritative even when disabled: falling back to the
  // legacy block would publish a budget the newer field says is switched off.
  const extra = record(limits.spend)
    ? spendMeter(limits.spend)
    : extraUsageMeter(limits.extra_usage);
  if (extra) meters.push(extra);
  const credits = resetCredits(limits.cedar_ember, now);
  return quotaResult({ id: PRODUCT_ID, status: 'ok', meters,
    planLabel: planLabel(payload.subscription_type), fetchedAt: now, dataAsOf: now,
    ...(credits || {}) });
}

// The OAuth payload carries the same windows at its top level and, unlike the
// CLI's answer, no subscription type at all: the plan can only come from the
// credential that authorised the read.
export function parseClaudeOAuthUsage(payload, { plan, now = new Date() } = {}) {
  if (!record(payload)) return null;
  const meters = windowMeters(payload, now);
  if (!meters) return null;
  const extraRaw = payload.extra_usage;
  if (malformedExtraUsage(extraRaw)) return null;
  if (record(payload.spend)) {
    const extra = spendMeter(payload.spend);
    if (extra) meters.push(extra);
  } else if (extraRaw !== undefined && extraRaw !== null) {
    // Money here is minor units and the payload declares its own exponent
    // (`decimal_places`, 2 => cents). An undeclared unit is unknowable, and a
    // wrong dollar figure is worse than none, so such a block is dropped whole.
    const places = number(extraRaw.decimal_places);
    const extra = places === null ? null : extraUsageMeter(extraRaw, 10 ** places);
    if (extra) meters.push(extra);
  }
  // A scoped-only account has no 5h or weekly window to pin the card to, but it
  // still has a limit to report; only an empty list is the "no window" answer.
  if (!meters.length) {
    return quotaResult({ id: PRODUCT_ID, status: 'no_data', meters: [],
      emptyReason: 'noWindow', planLabel: plan, fetchedAt: now, dataAsOf: now });
  }
  const credits = resetCredits(payload.cedar_ember, now);
  return quotaResult({ id: PRODUCT_ID, status: 'ok', meters,
    planLabel: plan, fetchedAt: now, dataAsOf: now, ...(credits || {}) });
}

function systemUserName() {
  try {
    return userInfo().username || undefined;
  } catch {
    return undefined;
  }
}

function childEnvironment(environment = process.env) {
  const result = { ...environment };
  for (const key of [
    'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_PID',
  ]) delete result[key];
  const path = result.PATH || '';
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const separator = pathDelimiter();
  result.PATH = [...new Set([...path.split(separator).filter(Boolean), ...extra])].join(separator);
  // Measured: with USER unset, the probe answers `rate_limits_available: false`
  // for an account that has plan limits, so a stripped service environment
  // reports "no plan limits" instead of the quota. Supply the name rather than
  // propagate the gap.
  if (!result.USER) result.USER = systemUserName();
  return result;
}

// Node CLIs installed by a version manager live under that manager's own tree,
// never in a system prefix, and a GUI app or launchd daemon starts with a
// minimal PATH. Probing PATH alone therefore reported "Claude Code CLI is not
// installed" on a machine where the tool sat in ~/.nvm or ~/.local/share/mise.
// The trees are platform-specific: mise's Windows shims are in
// %LOCALAPPDATA%\mise\shims, not the POSIX ~/.local/share/mise/shims, and npm's
// global prefix is %APPDATA%\npm. Every entry is a directory, so the caller
// resolves the platform's executable name (claude / claude.exe / claude.cmd)
// through the same PATHEXT rule PATH uses.
function installDirectories({ environment, home, platform }) {
  if (platform === 'win32') {
    const directories = [
      join(home, 'AppData', 'Roaming', 'npm'),
      join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'),
    ];
    // A GUI launch inherits a minimal environment, so the variables are read
    // from the injected one rather than assumed set.
    for (const [variable, trail] of [
      ['APPDATA', ['npm']],
      ['LOCALAPPDATA', ['mise', 'shims']],
    ]) {
      const value = environment[variable]?.trim().replace(/[/\\]+$/, '');
      if (value) directories.push(join(value, ...trail));
    }
    return directories;
  }

  // Shims first (they resolve the active version), then each installed version.
  const directories = [
    join(home, '.local', 'share', 'mise', 'shims'),
    join(home, '.volta', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.bun', 'bin'),
    join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    join(home, '.npm-global', 'bin'),
    // The two standard install prefixes, spelled out: neither is on a launchd
    // daemon's PATH.
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const root of [
    join(home, '.nvm', 'versions', 'node'),
    join(home, '.local', 'share', 'mise', 'installs', 'node'),
  ]) {
    let versions;
    try { versions = readdirSync(root); } catch { continue; }
    for (const version of versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
      directories.push(join(root, version, 'bin'));
    }
  }
  return directories;
}

// The native installer keeps the real binary per version and only a launcher in
// ~/.local/bin — the same layout on every platform (the documented uninstall
// removes %USERPROFILE%\.local\share\claude on Windows). The docs treat
// replacing that launcher with your own script as supported, so a missing or
// rewritten launcher must not hide an otherwise healthy install.
function nativeInstallerDirectories({ home }) {
  const root = join(home, '.local', 'share', 'claude', 'versions');
  let versions;
  try { versions = readdirSync(root); } catch { return []; }
  return versions
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map(version => join(root, version));
}

// Claude Desktop ships its own Claude Code build and updates it in place, so on
// a machine where the user never installed the CLI the only binary present is
// this one — and it is a full Claude Code (the probe works, and running it is
// what refreshes the stored login). Three things differ per platform, so none of
// them can be hardcoded: the user-data directory (Application Support / %APPDATA%
// / $XDG_CONFIG_HOME), the executable name (claude / claude.exe), and the bundle
// layout. Early builds put the app directly under the version
// (<version>/claude.app), current ones add a per-build content hash so several
// builds can sit side by side (<version>/<hash>/claude.app). Scanning only the
// first shape left the second reported as "not installed": the probe never ran,
// nothing refreshed the credential, and the quota card sat on expired_credentials.
function desktopClaudeCandidates({ environment, home, platform }) {
  const newestFirst = (a, b) => b.localeCompare(a, undefined, { numeric: true });
  // Windows installers put a `.exe` (or a `.cmd` shim) next to the build; POSIX
  // uses the bare name.
  const names = platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude'];
  // The macOS app bundle, a plain binary beside the build, and a bin/ subdir.
  const trails = [['claude.app', 'Contents', 'MacOS'], [], ['bin']];
  const candidates = [];
  for (const dataDir of claudeDesktopDataDirs({ environment, home, platform })) {
    const root = join(dataDir, 'claude-code');
    let versions;
    try { versions = readdirSync(root); } catch { continue; }
    for (const version of versions
      .filter(name => /^\d+(?:\.\d+){1,3}(?:[-+][\w.-]+)?$/.test(name))
      .sort(newestFirst)) {
      const versionDir = join(root, version);
      const builds = [versionDir];
      let entries;
      try { entries = readdirSync(versionDir, { withFileTypes: true }); } catch { entries = []; }
      for (const entry of entries
        .filter(item => item.isDirectory() && item.name !== 'claude.app')
        .map(item => item.name)
        .sort(newestFirst)) {
        builds.push(join(versionDir, entry));
      }
      for (const build of builds) {
        for (const trail of trails) {
          for (const name of names) candidates.push(join(build, ...trail, name));
        }
      }
    }
  }
  return candidates;
}

export function findClaudeBinary({ environment = process.env, home = homedir(), platform = process.platform } = {}) {
  const explicit = environment.VIBE_USAGE_CLAUDE_BIN?.trim();
  if (explicit && isExecutable(explicit, platform)) return explicit;

  // npm installs `claude.cmd` on Windows, not `claude`, so the named directories
  // and PATH entries go through the shared PATHEXT expansion: without it a
  // Windows machine with a healthy CLI reported as not installed and the probe
  // — the only route a non-OAuth login has — never ran.
  const pathDirectories = (environment.PATH || '').split(pathDelimiter(platform)).filter(Boolean);
  const onSearchPath = findExecutableInDirectories(
    'claude',
    [join(home, '.local', 'bin'), join(home, '.claude', 'local'), ...pathDirectories],
    { environment, platform },
  );
  if (onSearchPath) return onSearchPath;

  const installed = findExecutableInDirectories(
    'claude',
    [
      ...installDirectories({ environment, home, platform }),
      ...nativeInstallerDirectories({ home }),
    ],
    { environment, platform },
  );
  if (installed) return installed;

  const desktop = desktopClaudeCandidates({ environment, home, platform })
    .find(path => isExecutable(path, platform));
  if (desktop) return desktop;
  return null;
}

function sendControl(child, id, subtype) {
  child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype } })}\n`);
}

function killProcess(child, signal) {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, signal); return; } catch { /* use direct child */ }
  }
  try { child.kill(signal); } catch { /* process already exited */ }
}

function requestUsage(binary, {
  environment = process.env,
  spawnImpl = spawn,
  deadlineMs = DEADLINE_MS,
  termGraceMs = TERM_GRACE_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(binary, PROCESS_ARGUMENTS, {
        cwd: homedir(), env: childEnvironment(environment),
        stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32',
      });
    } catch {
      reject(new Error('Claude Code quota probe failed'));
      return;
    }
    let settled = false;
    let stopping = false;
    let requestedUsage = false;
    let payload;
    let stdoutBytes = 0;
    let buffer = '';
    let killTimer;
    const deadline = setTimeout(() => stop('Claude Code quota probe timed out'), deadlineMs);
    const cleanup = () => {
      clearTimeout(deadline);
      clearTimeout(killTimer);
      child.stdout?.removeAllListeners('data');
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error); else resolve(result);
    };
    const stop = message => {
      if (settled || stopping) return;
      stopping = true;
      killProcess(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcess(child, 'SIGKILL');
        finish(new Error(message));
      }, termGraceMs);
    };
    const parseLine = line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.type !== 'control_response' || !record(message.response)) return;
      const response = message.response;
      if (response.request_id === 'vibe-init' && !requestedUsage) {
        requestedUsage = true;
        try { sendControl(child, 'vibe-usage', 'get_usage'); }
        catch { stop('Claude Code quota probe failed'); }
      } else if (response.request_id === 'vibe-usage') {
        if (response.subtype !== 'success' || !record(response.response)) {
          stop('Claude Code quota probe returned no data');
          return;
        }
        payload = response.response;
        child.stdin.end();
      }
    };
    child.on('error', () => finish(new Error('Claude Code quota probe failed')));
    // A binary that exits before reading stdin makes the pending write fail
    // with EPIPE; without this listener the stream's 'error' event would be
    // unhandled and crash the CLI. The close handler reports the failure.
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        stop('Claude Code quota response exceeded the output limit');
        return;
      }
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        parseLine(line);
      }
    });
    child.on('close', code => {
      if (payload && code === 0) finish(null, payload);
      else finish(new Error('Claude Code quota probe failed'));
    });
    try { sendControl(child, 'vibe-init', 'initialize'); }
    catch { stop('Claude Code quota probe failed'); }
  });
}

// --- OAuth route (preferred) ----------------------------------------------
// Everything here is read-only. Claude Code owns the refresh token; writing a
// rotated one back into its credential store is how a usage reader logs the
// user out, so this provider never refreshes, never rewrites, and never deletes
// a credential. An expired login is reported as such, and running Claude Code
// once — or the CLI probe below — is what refreshes it.

function credentialPath({ environment = process.env, home = homedir() } = {}) {
  const configured = environment.CLAUDE_CONFIG_DIR?.trim();
  const dir = configured ? configured.replace(/^~(?=$|[\\/])/, home) : join(home, '.claude');
  return join(dir, '.credentials.json');
}

function credentialRecord(text) {
  try {
    const parsed = JSON.parse(text);
    return record(parsed?.claudeAiOauth) ? parsed.claudeAiOauth : null;
  } catch {
    return null;
  }
}

function readKeychainCredential() {
  // macOS keeps the login in the Keychain and `security` is the only reader a
  // zero-dependency CLI has. Claude Code recreates that item and can drop the
  // ACL entry that let another binary read it, in which case macOS raises a GUI
  // prompt — fatal for a background sync. The timeout bounds that: a prompt or a
  // locked Keychain ends as "no credential here" and the CLI probe takes over.
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise(resolve => {
    execFile('/usr/bin/security',
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'],
      { timeout: KEYCHAIN_TIMEOUT_MS, maxBuffer: 64 * 1024, encoding: 'utf8' },
      (error, stdout) => { resolve(error ? null : credentialRecord(stdout)); });
  });
}

// Presence only, never the secret: `find-generic-password` without `-w` reads
// the item's public attributes, which needs no ACL grant and so cannot raise
// the Keychain prompt that makes reading the password unusable from a
// background sync. On macOS this is the only place the login lives — Claude
// Code never writes ~/.claude/.credentials.json there — so checking just the
// file made every Keychain-only machine report 未偵測到 even though its OAuth
// route had a perfectly good login to read.
function keychainCredentialPresent() {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync('/usr/bin/security',
      ['find-generic-password', '-s', KEYCHAIN_SERVICE],
      { timeout: KEYCHAIN_TIMEOUT_MS, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function claudeCredentialsPresent({ environment = process.env, home = homedir() } = {}) {
  if (environment.VIBE_USAGE_CLAUDE_OAUTH_TOKEN?.trim()) return true;
  return existsSync(credentialPath({ environment, home })) || keychainCredentialPresent();
}

export async function readClaudeCredentials({
  environment = process.env,
  home = homedir(),
  readKeychain = readKeychainCredential,
} = {}) {
  const override = environment.VIBE_USAGE_CLAUDE_OAUTH_TOKEN?.trim();
  if (override) return { accessToken: override };
  try {
    const fromFile = credentialRecord(readFileSync(credentialPath({ environment, home }), 'utf8'));
    if (fromFile) return fromFile;
  } catch { /* no credential file: the Keychain is the macOS home for it */ }
  return (await readKeychain()) || null;
}

// The endpoint gates the reset-credit inventory on the caller's CLI version: an
// older one is answered `cedar_ember.eligible: false, ineligible_reason:
// "cli_version"` and no grants, which is indistinguishable from an account that
// holds none. The version therefore has to be the real one. The official
// installer and the version managers keep it in the path
// (…/versions/2.1.321); a stable symlink (…/bin/claude) hides it, so the link is
// resolved before the path is read, and the installer tree is scanned when even
// that fails.
function claudeVersionFromBinary(binary) {
  if (typeof binary !== 'string' || !binary) return null;
  let resolved = null;
  try { resolved = realpathSync(binary); } catch { /* the link target may be gone */ }
  for (const candidate of [resolved, binary]) {
    const match = typeof candidate === 'string'
      ? /[\\/]versions[\\/](\d+\.\d+\.\d+)/.exec(candidate) : null;
    if (match) return match[1];
  }
  return null;
}

function newestInstalledClaudeVersion(home) {
  try {
    return readdirSync(join(home, '.local', 'share', 'claude', 'versions'))
      .filter(name => /^\d+\.\d+\.\d+$/.test(name))
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))[0]
      || null;
  } catch {
    return null;
  }
}

// The endpoint is served to Claude Code's own client, so a read arrives as that
// client — and asks for the inventory only when the version is recent enough.
// Asking `claude --version` would spawn a process on the route that exists to
// avoid one, so the version comes from the install itself.
function claudeUserAgent(environment, home) {
  let version = null;
  try {
    version = claudeVersionFromBinary(findClaudeBinary({ environment, home }))
      || newestInstalledClaudeVersion(home);
  } catch { /* the constant is enough */ }
  return `claude-cli/${version || CLAUDE_USER_AGENT_VERSION} (external, cli)`;
}

// `Retry-After` is either a number of seconds or an HTTP date. Anything else is
// ignored, which leaves the default cooldown in charge.
function retryAfterDate(response, now) {
  try {
    const raw = typeof response?.headers?.get === 'function'
      ? response.headers.get('retry-after') : null;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const value = raw.trim();
    if (/^\d+$/.test(value)) return new Date(now.getTime() + Number(value) * 1000);
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}

// The reset-credit inventory rides on the usage request as an optional query.
// A build or an account that rejects the query still has the quota to report,
// so one retry without it decides the read instead of a status code that only
// concerns the optional part.
async function requestOAuthUsage({ fetchImpl, url, headers }) {
  const send = (target) => fetchImpl(target, {
    headers, signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
  });
  const first = await send(url);
  if (first.status !== 400 && first.status !== 403) return first;
  return send(url.split('?')[0]);
}

async function fetchClaudeOAuthQuota({
  environment, home, now, fetchImpl, credential, tokenScope,
}) {
  // No local login to read: nothing here can speak for the account, so the CLI
  // probe answers instead (it also covers API-key and cloud-provider logins).
  if (!credential) return null;
  const plan = planLabelFromCredential(credential);
  const token = typeof credential.accessToken === 'string' ? credential.accessToken.trim() : '';
  const expiresAt = number(credential.expiresAt);
  // A credential record carrying no access token is a dead login, not a missing
  // install: Claude Code leaves exactly that record behind when a login is
  // revoked, and the desktop app's own sign-in never writes this record at all.
  // Reporting it as `missing_credentials` told the dashboard that nothing was
  // installed here — wrong, and it hid the one action that fixes it.
  if (!token || (expiresAt !== null && expiresAt <= now.getTime())) {
    return quotaResult({ id: PRODUCT_ID, status: 'expired_credentials', meters: [],
      planLabel: plan, fetchedAt: now, dataAsOf: now });
  }
  // A 429 named a wait. Asking again every sync cycle is how a background
  // reader turns a short pause into a longer block, so the route stays off
  // until it passes; the CLI probe still answers in the meantime.
  const cooldown = cooldownKey(PRODUCT_ID, token);
  const blocked = blockedUntil(cooldown, { environment, home, now });
  if (blocked) {
    return quotaResult({ id: PRODUCT_ID, status: 'retryable_error',
      message: `Claude usage is rate limited until ${blocked.toISOString()}`, fetchedAt: now });
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    'anthropic-beta': OAUTH_BETA,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': claudeUserAgent(environment, home),
  };
  try {
    const response = await requestOAuthUsage({
      fetchImpl,
      url: OAUTH_USAGE_URL + OAUTH_RESET_CREDITS_QUERY,
      headers,
    });
    if (response.status === 401 || response.status === 403) {
      return quotaResult({ id: PRODUCT_ID, status: 'unauthorized', meters: [],
        planLabel: plan, fetchedAt: now, dataAsOf: now });
    }
    if (response.status === 429) {
      recordRateLimit(cooldown, retryAfterDate(response, now), { environment, home, now });
      return quotaResult({ id: PRODUCT_ID, status: 'retryable_error',
        message: 'Claude usage is rate limited', fetchedAt: now });
    }
    if (!response.ok) {
      return quotaResult({ id: PRODUCT_ID, status: 'retryable_error',
        message: `Claude usage request failed (${response.status})`, fetchedAt: now });
    }
    const payload = await response.json();
    const result = parseClaudeOAuthUsage(payload, { plan, now });
    if (result) {
      // Only an eligible answer is authoritative about the inventory: an
      // ineligible one (old CLI version) is "unknown" and must not clear it.
      if (tokenScope && record(payload.cedar_ember) && payload.cedar_ember.eligible === true) {
        rememberResetCredits(result, tokenScope, environment);
      }
      recordSuccess(cooldown, { environment, home, now });
      return result;
    }
    return quotaResult({ id: PRODUCT_ID, status: 'retryable_error',
      message: 'Claude usage response was not understood', fetchedAt: now });
  } catch {
    // Network faults, timeouts and unreadable bodies are transient: the caller
    // keeps the last captured snapshot instead of blanking the card.
    return quotaResult({ id: PRODUCT_ID, status: 'retryable_error',
      message: 'Claude usage request failed', fetchedAt: now });
  }
}

async function fetchClaudeCliQuota({
  environment, home, now, spawnImpl, deadlineMs, termGraceMs,
}) {
  const binary = findClaudeBinary({ environment, home });
  if (!binary) {
    return quotaResult({ id: PRODUCT_ID, status: 'missing_credentials',
      message: 'Claude Code CLI is not installed', fetchedAt: now });
  }
  try {
    const payload = await requestUsage(binary, { environment, spawnImpl, deadlineMs, termGraceMs });
    const result = parseClaudeUsage(payload, now);
    if (result) return result;
    if (payload.rate_limits_available === false) {
      return quotaResult({ id: PRODUCT_ID, status: 'no_data', meters: [],
        emptyReason: 'sessionWithoutPlanLimits', fetchedAt: now, dataAsOf: now });
    }
  } catch { /* do not expose subprocess output or errors */ }
  return quotaResult({ id: PRODUCT_ID, status: 'retryable_error',
    message: 'Claude Code quota probe failed or returned an unknown response', fetchedAt: now });
}

export async function fetchClaudeCodeQuota({
  environment = process.env,
  home = homedir(),
  now = new Date(),
  spawnImpl = spawn,
  deadlineMs = DEADLINE_MS,
  termGraceMs = TERM_GRACE_MS,
  fetchImpl = globalThis.fetch,
  readKeychain = readKeychainCredential,
} = {}) {
  const credential = await readClaudeCredentials({ environment, home, readKeychain });
  const token = typeof credential?.accessToken === 'string' ? credential.accessToken.trim() : '';
  const tokenScope = token ? quotaCacheScope(PRODUCT_ID, token) : null;
  const oauth = await fetchClaudeOAuthQuota({
    environment, home, now, fetchImpl, credential, tokenScope,
  });
  if (oauth?.status === 'ok') return oauth;

  const clim = await fetchClaudeCliQuota({ environment, home, now, spawnImpl, deadlineMs, termGraceMs });
  if (clim.status === 'ok') {
    // The probe cannot see the reset-credit inventory; carry the last one the
    // OAuth route reported for this same login while its expiry still holds.
    const remembered = loadResetCredits(PRODUCT_ID, tokenScope, environment, now);
    return remembered && clim.resetCredits === undefined
      ? Object.assign(clim, remembered)
      : clim;
  }

  // Neither route produced windows. When OAuth had a login to read, its verdict
  // is the actionable one — it is the answer that speaks for the account (an
  // expired or rejected login, or a window-less plan); a transient OAuth
  // failure is also the honest answer, and the caller serves its cached
  // snapshot for it. Without a local login, the CLI's answer is all we have.
  return oauth || clim;
}
