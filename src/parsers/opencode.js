import { readdirSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { aggregateToBuckets, extractSessions } from './aggregate.js';
import { queryDbJson, sqliteUnavailableError, isSqliteUnavailableError } from './sqlite.js';
import { getOpenCodeStores } from '../opencode-roots.js';

// Select only accounting/timing metadata, never message text or tool inputs.
// Keep the existing top-level model/project precedence for old uploads.
const V1_QUERY = `SELECT id, session_id AS sessionID,
    json_extract(data, '$.role') AS role,
    json_extract(data, '$.time.created') AS created,
    coalesce(json_extract(data, '$.modelID'), json_extract(data, '$.model.modelID')) AS modelID,
    coalesce(json_extract(data, '$.providerID'), json_extract(data, '$.model.providerID')) AS providerID,
    json_extract(data, '$.tokens') AS tokens,
    json_extract(data, '$.path.root') AS rootPath
    FROM message ORDER BY id`;

// OpenCode 2.x stores the same accounting in the event-sourced projection
// `session_message`: the row's `type` is the role, `data.model.id` the model,
// `data.tokens` the counters. Message data carries no `path`, so the project
// comes from the session row's `directory`; the session table is `session_v2`
// in 2.x and `session` before that (both names in the wild, issue #114). Only
// column/JSON expressions are selected -- never message text, tool payloads,
// or costs.
function v2Query(sessionTable) {
  return `SELECT m.id AS id, m.session_id AS sessionID,
    m.type AS role,
    coalesce(json_extract(m.data, '$.time.created'), m.time_created) AS created,
    coalesce(json_extract(m.data, '$.model.id'), json_extract(m.data, '$.modelID')) AS modelID,
    coalesce(json_extract(m.data, '$.model.providerID'), json_extract(m.data, '$.providerID')) AS providerID,
    json_extract(m.data, '$.tokens') AS tokens,
    s.directory AS directory
    FROM session_message m
    ${sessionTable ? `LEFT JOIN ${sessionTable} s ON s.id = m.session_id` : ''}
    WHERE m.type IN ('user', 'assistant')
    ORDER BY m.id`;
}

function readSqlite(path) {
  try {
    const tables = new Set(queryDbJson(path,
      `SELECT name FROM sqlite_master WHERE type = 'table'
       AND name IN ('message', 'session_message', 'session', 'session_v2')`)
      .map(row => row.name));
    if (!tables.has('message') && !tables.has('session_message')) {
      throw new Error(`不认识的表结构（没有 message / session_message 表）: ${path}`);
    }
    // Read both shapes when a migrated store keeps both: copies are merged by
    // (session, message id), and the legacy row is seen first so an equal copy
    // never renames a project that earlier uploads already used. Concat rather
    // than push(...rows): a real 2.x store passes the engine's argument limit
    // and throws "Maximum call stack size exceeded" before producing a bucket.
    let rows = [];
    if (tables.has('message')) rows = rows.concat(queryDbJson(path, V1_QUERY));
    if (tables.has('session_message')) {
      const sessionTable = tables.has('session_v2') ? 'session_v2'
        : (tables.has('session') ? 'session' : null);
      rows = rows.concat(queryDbJson(path, v2Query(sessionTable)));
    }
    return { rows, forks: readForkedSessions(path, tables) };
  } catch (err) {
    if (isSqliteUnavailableError(err)) throw sqliteUnavailableError('OpenCode');
    throw err;
  }
}

// A forked session copies its parent's history into the child with new message
// ids but the parent's timestamps. Those calls were already recorded (and
// billed) in the parent, so the child's copy must not count again — OpenCode's
// own stats endpoint excludes it the same way. Only the fork time is needed:
// every copied message predates the child's creation, every new one follows it.
function readForkedSessions(path, tables) {
  if (!tables.has('session_v2')) return new Map();
  let columns;
  try {
    columns = new Set(queryDbJson(path, 'PRAGMA table_info(session_v2)').map(row => row.name));
  } catch {
    return new Map();
  }
  if (!columns.has('time_created') || !columns.has('fork_session_id')) return new Map();
  const rows = queryDbJson(path, `SELECT id AS sessionID, time_created AS createdAt
    FROM session_v2 WHERE fork_session_id IS NOT NULL AND time_created IS NOT NULL`);
  return new Map(rows.map(row => [row.sessionID, Number(row.createdAt)]));
}

function readJson(path) {
  const rows = [];
  for (const dir of readdirSync(path, { withFileTypes: true })) {
    if (!dir.isDirectory() || !dir.name.startsWith('ses_')) continue;
    const sessionPath = join(path, dir.name);
    for (const file of readdirSync(sessionPath).sort()) {
      if (!file.endsWith('.json')) continue;
      const data = JSON.parse(readFileSync(join(sessionPath, file), 'utf8'));
      rows.push({ id: data.id || basename(file, '.json'), sessionID: dir.name,
        role: data.role, created: data.time?.created,
        modelID: data.modelID || data.model?.modelID,
        providerID: data.model?.providerID || data.providerID,
        tokens: data.tokens, rootPath: data.path?.root });
    }
  }
  return { rows, forks: new Map() };
}

function tokenSize(row) {
  const t = row.tokens;
  return ['input', 'output', 'reasoning'].reduce((n, key) => n + (Number(t?.[key]) || 0), 0)
    + (Number(t?.cache?.read) || 0);
}

export async function parse({ extraRoots = [] } = {}) {
  const warnings = [];
  const stores = getOpenCodeStores({ extraRoots, onWarning: message => warnings.push(message) });
  const records = new Map();
  for (const store of stores) {
    try {
      const { rows, forks } = store.kind === 'sqlite' ? readSqlite(store.path) : readJson(store.path);
      for (const [index, row] of rows.entries()) {
        const timestamp = new Date(row.created);
        if (!Number.isFinite(timestamp.getTime())) continue;
        // Copied fork history: already counted in the parent session.
        const forkedAt = forks.get(row.sessionID);
        if (forkedAt !== undefined && timestamp.getTime() < forkedAt) continue;
        if (typeof row.tokens === 'string') row.tokens = JSON.parse(row.tokens);
        const sessionId = row.sessionID || 'unknown';
        // Message ids are unique within an OpenCode session. Across stores,
        // keep the most complete copy; never dedup unrelated equal-sized calls.
        // Missing ids cannot prove that two stores hold the same record.
        const key = JSON.stringify([sessionId, row.id || `${store.path}:${index}`]);
        const old = records.get(key);
        if (!old || tokenSize(row) > tokenSize(old)) records.set(key, { ...row, timestamp, sessionId });
      }
    } catch (err) { warnings.push(`OpenCode: 无法读取 ${store.path}: ${err.message}`); }
  }
  if (warnings.length) return { buckets: [], sessions: [], skipped: true, warnings };

  const entries = [], events = [];
  for (const row of records.values()) {
    // Keep the existing project derivation and token semantics. Additional roots
    // must not rename previously uploaded projects/models or alter their counts.
    // V2 message rows carry no `path`, so they fall back to the session
    // directory; they come from a store the parser could not read before, so
    // nothing previously uploaded is relabelled by that fallback.
    const project = row.rootPath ? basename(row.rootPath)
      : (row.directory ? basename(row.directory) : 'unknown');
    const base = { source: 'opencode', project, timestamp: row.timestamp };
    events.push({ ...base, sessionId: row.sessionId, role: row.role === 'user' ? 'user' : 'assistant' });
    const tokens = row.tokens;
    if (!row.modelID || !tokens || (!tokens.input && !tokens.output)) continue;
    entries.push({ ...base, model: row.modelID,
      // Billing provider (Command Code catalog / OpenAI / OpenCode Zen / a
      // local OMLX). A router can serve one model id through several providers
      // at different rates, so this lets the price table pick the right layer.
      ...(row.providerID ? { provider: row.providerID } : {}),
      inputTokens: tokens.input || 0, outputTokens: tokens.output || 0,
      cachedInputTokens: tokens.cache?.read || 0, reasoningOutputTokens: tokens.reasoning || 0,
      // The store writes one cache-write total with no per-TTL breakdown and no
      // separate `tokens.total` column to reconcile against, so it goes to the
      // cheaper 5m cache-creation bucket -- the same rule as CodeArts Agent,
      // which reads this exact layout. Dropping it (the behaviour until
      // 2026-09-26) under-billed every Claude/Anthropic run through OpenCode.
      cacheCreation5mTokens: tokens.cache?.write || 0 });
  }
  return { buckets: aggregateToBuckets(entries), sessions: extractSessions(events) };
}
