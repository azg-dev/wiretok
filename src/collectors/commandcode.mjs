/**
 * Command Code CLI (`cmd`, npm: command-code) collector — read-only & incremental.
 *
 *   ~/.commandcode/projects/<project-slug>/<session-id>.jsonl
 *
 * Command Code (commandcode.ai) stores one append-only JSONL transcript per
 * session: a {"type":"session"} header (id, ISO timestamp, cwd) followed by
 * tree entries {type, id, parentId, timestamp, ...}. Assistant `message`
 * entries carry provider-reported `usage` (inputTokens/outputTokens/
 * cacheReadTokens/cacheWriteTokens) and the routed `model` ("provider/model").
 * Sidecars (<id>.meta.json) hold title/model lineage; checkpoints/prompts
 * sidecars are never opened. Timestamps are ISO strings on every entry, so
 * TTFT is not recorded by the harness; latency is approximated from the
 * preceding user entry in the same branch.
 *
 * Token semantics emitted (same as the other collectors):
 *   input_tokens = UNCACHED input, cache_read/cache_write separate,
 *   output_tokens as reported (Command Code reports no reasoning split),
 *   context_tokens = input + cache_read.
 *
 * NEVER reads ~/.commandcode/auth.json, providers.json, config.json, or any
 * credential material: only transcript *.jsonl files (and title-bearing
 * *.meta.json sidecars) under the projects root are opened.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getLocalSourcePaths } from '../contracts.mjs';
import {
  computeSpeedMetrics,
  debugLog,
  emptyResult,
  exists,
  getCursor,
  knownModelSet,
  num,
  parseJsonSafe,
  readJsonlIncremental,
  resolveModel,
  walkFiles,
} from './util.mjs';

function ctxMapLocal(db) {
  const m = new Map();
  try {
    if (db) {
      for (const r of db.prepare('SELECT model_id, context_window FROM models LIMIT 50000').all()) {
        if (r.context_window) m.set(r.model_id, r.context_window);
      }
    }
  } catch (err) {
    debugLog(err, 'commandcode:ctxMap');
  }
  return m;
}

function readMetaTitle(file) {
  // <id>.jsonl -> <id>.meta.json (title/model lineage only; never auth data)
  if (!file.endsWith('.jsonl')) return null;
  try {
    const meta = parseJsonSafe(fs.readFileSync(`${file.slice(0, -6)}.meta.json`, 'utf8'));
    return meta?.title || meta?.name || null;
  } catch {
    return null;
  }
}

function parseMs(v) {
  if (!v) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

export function collectCommandCode(db, opts = {}) {
  const res = emptyResult('command-code');
  const dirs = opts.commandcodeProjectsDirs || getLocalSourcePaths().commandcodeProjectsDirs || [];
  const roots = dirs.filter((r) => exists(r));
  if (!roots.length) {
    res.notes.push('command-code: ~/.commandcode/projects not found');
    return res;
  }
  const known = knownModelSet(db);
  const ctx = ctxMapLocal(db);
  const milestoneMs = opts.milestoneAt ? Date.parse(opts.milestoneAt) : (() => {
    try {
      const iso = db ? (db.prepare("SELECT value FROM meta WHERE key='milestone_at' LIMIT 1").get()?.value ?? null) : null;
      return iso ? Date.parse(iso) : null;
    } catch {
      return null;
    }
  })();
  const isTranscript = (p, n) =>
    n.endsWith('.jsonl') && !n.endsWith('.checkpoints.jsonl') && !n.endsWith('.prompts.jsonl') && !n.startsWith('hooks-audit');
  let files = 0;
  let changed = 0;

  for (const root of roots) {
    for (const file of walkFiles(root, isTranscript, 3)) {
      try {
        files++;
        const key = `cmdc:${path.relative(root, file)}`;
        const cur = getCursor(db, key);
        const r = readJsonlIncremental(file, cur);
        if (!r || (!r.lines.length && !r.reset)) continue;
        changed++;
        const st = r.reset ? {} : { ...(cur.extra || {}) };
        if (st.title === undefined) st.title = readMetaTitle(file);

        for (const ln of r.lines) {
          const txt = ln.text;
          if (!txt) continue;
          const mightMatter = txt.includes('"usage"') || txt.includes('"session"') || txt.includes('"session_info"') || txt.includes('"compaction"') || txt.includes('"user"');
          if (!mightMatter) continue;
          const o = parseJsonSafe(txt);
          if (!o || typeof o !== 'object') continue;

          if (o.type === 'session') {
            st.session_id = o.id || st.session_id;
            st.cwd = o.cwd || st.cwd;
            st.parent = o.parentSession || st.parent || null;
            continue;
          }
          if (o.type === 'session_info') {
            if (o.name) st.title = o.name;
            continue;
          }
          if (o.type === 'message' && o.message?.role === 'user') {
            const ms = parseMs(o.timestamp);
            if (ms) st.lastUserMs = ms;
            continue;
          }
          if (o.type === 'message' && o.message?.role === 'assistant') {
            const u = o.usage;
            if (!u || typeof u !== 'object') continue;
            const inTok = num(u.inputTokens);
            const cacheRead = num(u.cacheReadTokens);
            const cacheWrite = num(u.cacheWriteTokens);
            const outTok = num(u.outputTokens);
            if (inTok + cacheRead + cacheWrite + outTok <= 0) continue;

            const tsMs = parseMs(o.timestamp);
            const created = tsMs ? new Date(tsMs).toISOString() : null;
            const reqStart = st.lastUserMs && tsMs && tsMs >= st.lastUserMs && tsMs - st.lastUserMs <= 600000 ? st.lastUserMs : null;
            const latency_ms = reqStart && tsMs ? Math.round(tsMs - reqStart) : null;
            const { tpot_ms, tok_per_sec } = computeSpeedMetrics(outTok, latency_ms || 0);

            const rawModel = typeof o.model === 'string' && o.model ? o.model : 'unknown';
            const provider = rawModel.includes('/') ? rawModel.split('/')[0] : 'command-code';
            const { model_id, effort } = resolveModel(rawModel, known);
            const sid = st.session_id || path.basename(file, '.jsonl');
            res.events.push({
              dedup_key: `cmdc:${sid}:${ln.lineNo}`,
              source_tool: 'command-code',
              created_at: created,
              completed_at: created,
              session_id: sid,
              account_id: null,
              model_id,
              raw_model: rawModel,
              provider,
              endpoint_mode: 'chat_completions',
              endpoint: null,
              input_tokens: inTok,
              output_tokens: outTok,
              cache_read_tokens: cacheRead,
              cache_write_tokens: cacheWrite,
              reasoning_tokens: 0,
              context_tokens: inTok + cacheRead,
              context_window: ctx.get(model_id) ?? null,
              ttft_ms: null,
              ttfr_ms: null,
              ttfa_ms: null,
              tpot_ms,
              tok_per_sec,
              latency_ms,
              status: 'ok',
              era: created && milestoneMs !== null && Date.parse(created) < milestoneMs ? 'pre_milestone' : 'live',
              title: st.title || null,
              workspace: st.cwd || null,
              parent_session_id: st.parent || null,
              effort: effort || null,
              meta_json: JSON.stringify({ entry_id: o.id || undefined, parent_entry: o.parentId || undefined }),
            });
            continue;
          }
          if (o.type === 'compaction') {
            const sid = st.session_id || path.basename(file, '.jsonl');
            const tsMs = parseMs(o.timestamp);
            const created = tsMs ? new Date(tsMs).toISOString() : null;
            const u = o.usage && typeof o.usage === 'object' ? o.usage : null;
            res.events.push({
              dedup_key: `cmdc:${sid}:${ln.lineNo}`,
              source_tool: 'command-code',
              created_at: created,
              completed_at: created,
              session_id: sid,
              account_id: null,
              model_id: 'unknown',
              raw_model: o.model || null,
              provider: 'command-code',
              endpoint_mode: 'compaction',
              endpoint: null,
              input_tokens: num(u?.inputTokens),
              output_tokens: num(u?.outputTokens),
              cache_read_tokens: num(u?.cacheReadTokens),
              cache_write_tokens: num(u?.cacheWriteTokens),
              reasoning_tokens: 0,
              context_tokens: num(u?.inputTokens) + num(u?.cacheReadTokens),
              status: 'ok',
              era: created && milestoneMs !== null && Date.parse(created) < milestoneMs ? 'pre_milestone' : 'live',
              title: st.title || null,
              workspace: st.cwd || null,
              parent_session_id: st.parent || null,
              meta_json: JSON.stringify({ kind: 'compaction' }),
            });
          }
        }
        res.cursorUpdates.push({ key, byte_offset: r.newOffset, line_no: r.newLineNo, mtime_ms: Math.round(r.mtimeMs), size: r.size, extra: st });
      } catch (e) {
        res.errors.push(`command-code[${path.basename(file)}]: ${e.message}`);
      }
    }
  }
  res.counts['command-code'] = res.events.length;
  res.notes.push(`command-code: ${files} files, ${changed} changed, +${res.events.length} requests`);
  return res;
}
