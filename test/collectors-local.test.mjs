/**
 * Local collector tests: DeepSeek Harness (dsh) + Command Code (cmd).
 *
 *   node --no-warnings ./test/collectors-local.test.mjs
 *
 * Builds synthetic on-disk fixtures in the exact formats the harnesses write
 * (verified against dsh v3/v4 snapshot logs and a live Command Code 1.93.2
 * transcript) and asserts the collectors emit the expected request events.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync, constants } from 'node:zlib';
import { collectDsh } from '../src/collectors/dsh.mjs';
import { collectCommandCode } from '../src/collectors/commandcode.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiretok-coll-'));

/* ---------- dsh raw JSONL fixture ---------- */
const dshRoot = path.join(tmp, 'dsh-sessions');
const dshSessDir = path.join(dshRoot, '--tmp-proj--', 'sess-raw-1');
fs.mkdirSync(dshSessDir, { recursive: true });
const rawLines = [
  JSON.stringify({ type: 'session', version: 3, id: 'sess-raw-1', createdAt: 1788240617068, cwd: '/tmp/proj', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }),
  JSON.stringify({ type: 'model/selection', data: { model: 'deepseek-v4.1-flash', provider: 'deepseek-official' } }),
  JSON.stringify({ type: 'turn/start', data: { turn: 1 } }),
  JSON.stringify({
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'DONE' }], source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4.1-flash' }, id: 'm1' },
      usage: { inputTokens: 284, outputTokens: 22, cacheReadTokens: 4096, cacheWriteTokens: 128, reasoningTokens: 19 },
      stream: [
        { type: 'chunk', time: 1768449605000, chunk: { type: 'block-start' } },
        { type: 'chunk', time: 1768449609000, chunk: { type: 'finish' } },
      ],
    },
  }),
  JSON.stringify({
    type: 'compaction/summary',
    data: { compactionId: 'c1', summary: [{ type: 'text', text: 's' }], shadowedTokenCount: 356, provider: 'deepseek-official', model: 'deepseek-v4.1-flash', rawOutput: [], llmStreamCall: true, usage: { inputTokens: 9000, outputTokens: 120 } },
  }),
];
fs.writeFileSync(path.join(dshSessDir, 'session.v3.jsonl'), rawLines.join('\n') + '\n');

/* ---------- dsh zstd (two concatenated frames, checksummed) ---------- */
const dshSessDir2 = path.join(dshRoot, '--tmp-proj--', 'sess-zstd-1');
fs.mkdirSync(dshSessDir2, { recursive: true });
const zHeader = JSON.stringify({ type: 'session', version: 3, id: 'sess-zstd-1', createdAt: 1788240617068, cwd: '/tmp/proj', isSeeded: false, delegationDepth: 0 });
const frame1 = zstdCompressSync(Buffer.from(zHeader + '\n' + rawLines[1] + '\n'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
const frame2 = zstdCompressSync(Buffer.from(rawLines[3] + '\n'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
fs.writeFileSync(path.join(dshSessDir2, 'session.v3.jsonl.zstd'), Buffer.concat([frame1, frame2]));

/* ---------- Command Code fixture ---------- */
const ccRoot = path.join(tmp, 'cc-projects');
const ccProj = path.join(ccRoot, 'tmp-ccproj');
fs.mkdirSync(ccProj, { recursive: true });
const ccSid = '0ee6c731-9606-4700-8236-50b738b5937f';
const ccLines = [
  JSON.stringify({ type: 'session', version: 3, id: ccSid, timestamp: '2026-11-23T02:06:58.691Z', cwd: '/tmp/ccproj' }),
  JSON.stringify({ type: 'message', id: 'aaaa0001', parentId: null, timestamp: '2026-11-23T02:06:58.755Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
  JSON.stringify({ type: 'message', id: 'bbbb0002', parentId: 'aaaa0001', timestamp: '2026-11-23T02:06:59.755Z', message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }] }, usage: { inputTokens: 1234, outputTokens: 5, cacheReadTokens: 512, cacheWriteTokens: 0 }, model: 'deepseek/deepseek-v4.1-flash' }),
];
fs.writeFileSync(path.join(ccProj, `${ccSid}.jsonl`), ccLines.join('\n') + '\n');
fs.writeFileSync(path.join(ccProj, `${ccSid}.meta.json`), JSON.stringify({ title: 'test session', model: 'deepseek/deepseek-v4.1-flash' }));
// sidecars that must be ignored:
fs.writeFileSync(path.join(ccProj, `${ccSid}.checkpoints.jsonl`), '{}');
fs.writeFileSync(path.join(ccProj, `${ccSid}.prompts.jsonl`), '{}\n');

/* ---------- run ---------- */
const dshRes = collectDsh(null, { dshSessionsDirs: [dshRoot] });
const ccRes = collectCommandCode(null, { commandcodeProjectsDirs: [ccRoot] });

/* ---------- dsh assertions ---------- */
assert.equal(dshRes.errors.length, 0, `dsh errors: ${dshRes.errors.join('; ')}`);
const dshReqs = dshRes.events.filter((e) => e.endpoint_mode !== 'compaction');
const dshComp = dshRes.events.filter((e) => e.endpoint_mode === 'compaction');
assert.equal(dshReqs.length, 2, `expected 2 dsh request events (raw + zstd), got ${dshReqs.length}`);
assert.equal(dshComp.length, 1, `expected 1 dsh compaction event, got ${dshComp.length}`);
for (const e of dshReqs) {
  assert.equal(e.source_tool, 'dsh');
  assert.equal(e.input_tokens, 284, 'uncached input');
  assert.equal(e.cache_read_tokens, 4096);
  assert.equal(e.cache_write_tokens, 128);
  assert.equal(e.output_tokens, 3, 'output excludes reasoning (22 - 19)');
  assert.equal(e.reasoning_tokens, 19);
  assert.equal(e.context_tokens, 284 + 4096);
  assert.equal(e.model_id, 'deepseek-v4.1-flash');
  assert.equal(e.provider, 'deepseek-official');
  assert.equal(e.workspace, '/tmp/proj');
  assert.equal(e.latency_ms, 4000, 'stream span 4s');
  assert.ok(e.tok_per_sec > 0, 'tok/s computed');
}
const zstdEv = dshReqs.find((e) => e.session_id === 'sess-zstd-1');
assert.ok(zstdEv, 'zstd session decoded');
assert.equal(dshComp[0].context_tokens, 356, 'compaction reports shadowed tokens');
assert.equal(dshComp[0].meta_json.includes('compaction'), true);

/* ---------- command-code assertions ---------- */
assert.equal(ccRes.errors.length, 0, `cmd errors: ${ccRes.errors.join('; ')}`);
assert.equal(ccRes.events.length, 1, `expected 1 command-code event, got ${ccRes.events.length}`);
const ce = ccRes.events[0];
assert.equal(ce.source_tool, 'command-code');
assert.equal(ce.input_tokens, 1234);
assert.equal(ce.cache_read_tokens, 512);
assert.equal(ce.output_tokens, 5);
assert.equal(ce.context_tokens, 1234 + 512);
assert.equal(ce.provider, 'deepseek');
assert.equal(ce.raw_model, 'deepseek/deepseek-v4.1-flash');
assert.equal(ce.session_id, ccSid);
assert.equal(ce.title, 'test session');
assert.equal(ce.latency_ms, 1000, 'latency from preceding user entry');

/* ---------- incremental cursor behavior (raw dsh) ---------- */
const fakeCursorDb = null; // cursors are returned; verify they carry offsets
const upd = dshRes.cursorUpdates.find((c) => c.key.includes('sess-raw-1'));
assert.ok(upd && upd.byte_offset > 0 && upd.line_no >= rawLines.length, 'cursor advanced');

console.log('collectors-local: all assertions passed');
console.log(`  dsh: ${dshRes.notes.join(' | ')}`);
console.log(`  command-code: ${ccRes.notes.join(' | ')}`);
fs.rmSync(tmp, { recursive: true, force: true });
