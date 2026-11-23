/**
 * DeepSeek Harness (dsh) collector — read-only & incremental.
 *
 *   $DSH_HOME/sessions/** / session*.jsonl[.zstd]      (default ~/.dsh/sessions)
 *
 * dsh (github.com/deepseek-ai/deepseek-harness) stores one append-only log per
 * session: a {"type":"session"} header line followed by event records
 * {"type":..., "data":...}. `assistant/message` events carry provider-reported
 * `usage` (inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens/
 * reasoningTokens) and `message.source.{model,provider}`; `model/selection`
 * switches the active model; `compaction/summary` records context compaction
 * with its own usage. Physical encoding is raw UTF-8 lines (`compression:
 * 'none'`) or concatenated checksummed Zstandard frames (the shipped default),
 * matching dsh-session-persistence-jsonl. A torn final frame (crash mid-write)
 * is skipped, mirroring dsh's own recovery.
 *
 * Token semantics emitted (same as the other collectors):
 *   input_tokens = UNCACHED input, cache_read/cache_write separate,
 *   output_tokens EXCLUDES reasoning_tokens (dsh outputTokens includes it),
 *   context_tokens = input + cache_read.
 *
 * NEVER reads $DSH_HOME/.credentials.yaml, providers/auth config, or any other
 * file: only session*.jsonl / session*.jsonl.zstd logs under the sessions root.
 */
import fs from 'node:fs';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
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
  statSafe,
  walkFiles,
} from './util.mjs';

const ZSTD_MAGIC = 0xfd2fb528;

/**
 * Locate complete Zstandard frames in a concatenated-frame container without
 * trusting frame content sizes. Returns null on structural corruption; a torn
 * final frame simply yields the complete frames before it.
 */
function scanZstdFrames(buf) {
  const frames = [];
  let off = 0;
  while (off < buf.length) {
    const start = off;
    if (buf.length - off < 4 || buf.readUInt32LE(off) !== ZSTD_MAGIC) return frames.length ? frames : null;
    off += 4;
    if (off >= buf.length) break;
    const fhd = buf[off++];
    const fcsFlag = fhd >> 6;
    const singleSegment = (fhd >> 5) & 1;
    const hasChecksum = (fhd >> 2) & 1;
    const dictFlag = fhd & 3;
    if (!singleSegment) off += 1; // window descriptor
    off += [0, 1, 2, 4][dictFlag];
    off += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
    let done = false;
    for (;;) {
      if (off + 3 > buf.length) { done = true; break; } // torn tail
      const bh = buf.readUIntLE(off, 3);
      off += 3;
      const last = bh & 1;
      const btype = (bh >> 1) & 3;
      const bsize = bh >> 3;
      if (btype === 3) return frames.length ? frames : null; // reserved block type
      off += btype === 1 ? 1 : bsize; // RLE blocks store one byte
      if (off > buf.length) { done = true; break; }
      if (last) break;
    }
    if (done) break;
    if (hasChecksum) off += 4;
    if (off > buf.length) break;
    frames.push([start, off]);
  }
  return frames;
}

/** Decode a dsh session artifact to UTF-8 text; null when nothing decodable. */
function decodeSessionFile(file) {
  if (file.endsWith('.zstd')) {
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch (err) {
      debugLog(err, 'dsh:read');
      return null;
    }
    const frames = scanZstdFrames(buf);
    if (!frames || !frames.length) return null;
    const parts = [];
    for (const [s, e] of frames) {
      try {
        parts.push(zstdDecompressSync(buf.subarray(s, e)));
      } catch (err) {
        debugLog(err, 'dsh:zstd-frame');
      }
    }
    if (!parts.length) return null;
    return Buffer.concat(parts).toString('utf8');
  }
  return null; // raw files go through readJsonlIncremental instead
}

function ctxMapLocal(db) {
  const m = new Map();
  try {
    if (db) {
      for (const r of db.prepare('SELECT model_id, context_window FROM models LIMIT 50000').all()) {
        if (r.context_window) m.set(r.model_id, r.context_window);
      }
    }
  } catch (err) {
    debugLog(err, 'dsh:ctxMap');
  }
  return m;
}

/** Shared line handler: fold one parsed dsh event record into state + events. */
function handleDshLine({ o, lineNo, file, st, res, known, ctx, milestoneMs }) {
  const t = o?.type;
  if (!t) return;
  const d = o.data || {};

  if (t === 'session') {
    st.session_id = o.id || st.session_id;
    st.cwd = o.cwd || st.cwd;
    st.createdAt = num(o.createdAt, 0) || null;
    st.parent = o.parentSession || st.parent || null;
    st.preset = o.agentPreset || st.preset;
    st.depth = num(o.delegationDepth, 0);
    return;
  }
  if (t === 'model/selection') {
    st.model = d.model || st.model;
    st.provider = d.provider || st.provider;
    st.effort = d.reasoningEffort || st.effort || null;
    return;
  }
  if (t === 'session/title') {
    st.title = d.title || st.title;
    return;
  }
  if (t === 'assistant/message') {
    const u = d.usage;
    if (!u || typeof u !== 'object') return;
    const inTok = num(u.inputTokens);
    const cacheRead = num(u.cacheReadTokens);
    const cacheWrite = num(u.cacheWriteTokens);
    const reasoning = num(u.reasoningTokens);
    const outTok = Math.max(0, num(u.outputTokens) - reasoning);
    if (inTok + cacheRead + cacheWrite + reasoning + num(u.outputTokens) <= 0) return;

    // Timing from the recorded stream chunks (epoch ms), when present.
    let firstMs = null;
    let lastMs = null;
    if (Array.isArray(d.stream)) {
      for (const rec of d.stream) {
        const ms = num(rec?.time, NaN);
        if (!Number.isFinite(ms) || ms <= 0) continue;
        if (firstMs === null || ms < firstMs) firstMs = ms;
        if (lastMs === null || ms > lastMs) lastMs = ms;
      }
    }
    const fileMs = Math.round(statSafe(file)?.mtimeMs || 0) || null;
    const createdMs = lastMs || st.lastMs || st.createdAt || fileMs;
    const created = createdMs ? new Date(createdMs).toISOString() : null;
    if (createdMs) st.lastMs = createdMs;
    const latency_ms = firstMs && lastMs && lastMs > firstMs ? Math.round(lastMs - firstMs) : null;
    const { tpot_ms, tok_per_sec } = computeSpeedMetrics(outTok + reasoning, latency_ms || 0);

    const rawModel = d.message?.source?.model || st.model || 'unknown';
    const { model_id, effort } = resolveModel(rawModel, known);
    const sid = st.session_id || path.basename(path.dirname(file));
    res.events.push({
      dedup_key: `dsh:${sid}:${lineNo}`,
      source_tool: 'dsh',
      created_at: created,
      completed_at: created,
      session_id: sid,
      account_id: null,
      model_id,
      raw_model: rawModel,
      provider: d.message?.source?.provider || st.provider || 'deepseek',
      endpoint_mode: 'chat_completions',
      endpoint: null,
      input_tokens: inTok,
      output_tokens: outTok,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      reasoning_tokens: reasoning,
      context_tokens: inTok + cacheRead,
      context_window: ctx.get(model_id) ?? null,
      ttft_ms: null, // request-send time is not in the log; only stream span is
      ttfr_ms: null,
      ttfa_ms: null,
      tpot_ms,
      tok_per_sec,
      latency_ms,
      status: d.interrupted ? 'interrupted' : 'ok',
      era: created && milestoneMs !== null && Date.parse(created) < milestoneMs ? 'pre_milestone' : 'live',
      title: st.title || null,
      workspace: st.cwd || null,
      parent_session_id: st.parent || null,
      effort: effort || st.effort || null,
      meta_json: JSON.stringify({
        turn: d.turn,
        step: d.step,
        agent_preset: st.preset || undefined,
        delegation_depth: st.depth || undefined,
      }),
    });
    return;
  }
  if (t === 'compaction/summary') {
    const u = d.usage && typeof d.usage === 'object' ? d.usage : null;
    const sid = st.session_id || path.basename(path.dirname(file));
    const createdMs = st.lastMs || statSafe(file)?.mtimeMs || null;
    const created = createdMs ? new Date(Math.round(createdMs)).toISOString() : null;
    const rawModel = d.model || st.model || 'unknown';
    const { model_id } = resolveModel(rawModel, known);
    res.events.push({
      dedup_key: `dsh:${sid}:${lineNo}`,
      source_tool: 'dsh',
      created_at: created,
      completed_at: created,
      session_id: sid,
      account_id: null,
      model_id,
      raw_model: rawModel,
      provider: d.provider || st.provider || 'deepseek',
      endpoint_mode: 'compaction',
      endpoint: null,
      input_tokens: num(u?.inputTokens),
      output_tokens: Math.max(0, num(u?.outputTokens) - num(u?.reasoningTokens)),
      cache_read_tokens: num(u?.cacheReadTokens),
      cache_write_tokens: num(u?.cacheWriteTokens),
      reasoning_tokens: num(u?.reasoningTokens),
      context_tokens: num(d.shadowedTokenCount) || num(u?.inputTokens) + num(u?.cacheReadTokens),
      context_window: ctx.get(model_id) ?? null,
      status: 'ok',
      era: created && milestoneMs !== null && Date.parse(created) < milestoneMs ? 'pre_milestone' : 'live',
      title: st.title || null,
      workspace: st.cwd || null,
      parent_session_id: st.parent || null,
      meta_json: JSON.stringify({ kind: 'compaction', shadowed_tokens: num(d.shadowedTokenCount) || undefined }),
    });
  }
}

export function collectDsh(db, opts = {}) {
  const res = emptyResult('dsh');
  const dirs = opts.dshSessionsDirs || getLocalSourcePaths().dshSessionsDirs || [];
  const roots = dirs.filter((r) => exists(r));
  if (!roots.length) {
    res.notes.push('dsh: no dsh sessions root found (~/.dsh/sessions, $DSH_HOME/sessions)');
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
  const isLog = (p, n) => /^session(\.v\d+)?\.jsonl(\.zstd)?$/.test(n);
  let files = 0;
  let changed = 0;

  for (const root of roots) {
    for (const file of walkFiles(root, isLog, 3)) {
      try {
        files++;
        const key = `dsh:${path.relative(root, file)}`;
        const cur = getCursor(db, key);

        if (file.endsWith('.zstd')) {
          // Append-only compressed log: re-decode on change, dedup keys keep re-emission idempotent.
          const st0 = statSafe(file);
          if (!st0) continue;
          if (cur.extra?.size === st0.size && cur.extra?.mtime_ms === Math.round(st0.mtimeMs)) continue;
          changed++;
          const text = decodeSessionFile(file);
          if (!text) {
            res.notes.push(`dsh: ${path.basename(file)}: no decodable frames yet`);
            continue;
          }
          const st = {};
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const txt = lines[i];
            if (!txt || (!txt.includes('"usage"') && !txt.includes('"session"') && !txt.includes('"model/selection"') && !txt.includes('"compaction/summary"') && !txt.includes('"session/title"'))) continue;
            const o = parseJsonSafe(txt);
            if (!o) continue;
            handleDshLine({ o, lineNo: i + 1, file, st, res, known, ctx, milestoneMs });
          }
          res.cursorUpdates.push({ key, byte_offset: st0.size, line_no: lines.length, mtime_ms: Math.round(st0.mtimeMs), size: st0.size, extra: { size: st0.size, mtime_ms: Math.round(st0.mtimeMs), ...st } });
          continue;
        }

        const r = readJsonlIncremental(file, cur);
        if (!r || (!r.lines.length && !r.reset)) continue;
        changed++;
        const st = r.reset ? {} : { ...(cur.extra || {}) };
        for (const ln of r.lines) {
          const txt = ln.text;
          if (!txt) continue;
          const mightMatter =
            txt.includes('"usage"') ||
            txt.includes('"session"') ||
            txt.includes('"model/selection"') ||
            txt.includes('"compaction/summary"') ||
            txt.includes('"session/title"');
          if (!mightMatter) continue;
          const o = parseJsonSafe(txt);
          if (!o) continue;
          handleDshLine({ o, lineNo: ln.lineNo, file, st, res, known, ctx, milestoneMs });
        }
        res.cursorUpdates.push({ key, byte_offset: r.newOffset, line_no: r.newLineNo, mtime_ms: Math.round(r.mtimeMs), size: r.size, extra: st });
      } catch (e) {
        res.errors.push(`dsh[${path.basename(file)}]: ${e.message}`);
      }
    }
  }
  res.counts.dsh = res.events.length;
  res.notes.push(`dsh: ${files} files, ${changed} changed, +${res.events.length} requests`);
  return res;
}
