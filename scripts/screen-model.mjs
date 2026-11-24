#!/usr/bin/env node
/**
 * dsh-think-zh 候选翻译模型筛选器。
 *
 * 用与插件生产环境**完全相同**的请求形状打候选模型（POST /api/chat、
 * stream:false、think:false、temperature 0、num_predict 1024、num_ctx 4096、
 * 同一份系统提示词），测延迟 + 格式合规 + 标识符保留 + Markdown 保留 +
 * 尾句形态 + 覆盖率线索。
 *
 * 用法:
 *   node scripts/screen-model.mjs --model qwen3:0.6b [--runs 3] [--outdir screening]
 *
 * 计时全程持有全局锁 /tmp/thinkzh-bench.lock：同一时刻只允许一个模型跑计时
 * 请求，避免 GPU 争抢把延迟数字污染掉。ollama pull 不需要锁、可以并行。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { translationSystemPrompt } from '../lib/translate.js';

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};

const model = argOf('--model', undefined);
if (model === undefined) {
  console.error('用法: node scripts/screen-model.mjs --model <ollama 模型> [--runs 3] [--outdir screening]');
  process.exit(1);
}
const runs = Math.max(1, Number(argOf('--runs', '3')));
const outdir = argOf('--outdir', 'screening');
const base = String(argOf('--url', 'http://127.0.0.1:11434')).replace(/\/+$/, '');
const here = path.dirname(fileURLToPath(import.meta.url));
const outRoot = path.resolve(here, '..', outdir);

/** 与 scripts/bench-engine.mjs 相同的 4 个样本形态 + 1 个漏句探测样本。 */
const SAMPLES = [
  {
    id: 'prose',
    text: 'The user wants the reasoning text translated into Chinese while streaming. Let me check the slot registry first. I need to shadow the assistant-step entry at a lower priority so the built-in renderer can be wrapped. The session log must stay untouched.',
    expect: { identifiers: ['slot registry', 'assistant-step'], markers: [], groups: [] },
  },
  {
    id: 'markdown',
    text: '- Step 1: read the config file.\n- Step 2: patch the loader so the new row is inserted.\n\nNow I should verify the tree rebuilds without touching the desktop profile.',
    expect: { identifiers: [], markers: ['- '], groups: [] },
  },
  {
    id: 'code',
    text: 'The failure comes from an empty provider name. Run this to confirm:\n```bash\ndsh plugin --profile desktop add file:/tmp/dsh-think-zh\n```\nIf that prints MODULE_NOT_FOUND the bundle was never built.',
    expect: { identifiers: ['dsh plugin --profile desktop add', 'MODULE_NOT_FOUND'], markers: ['```'], groups: [] },
  },
  {
    id: 'tail',
    text: 'I think the cleanest approach is to reuse the existing disclosure state so the row does not',
    expect: { identifiers: [], markers: [], groups: [] },
  },
  {
    id: 'coverage',
    text: 'Open the config first. Then patch the loader row. Next rebuild the tree. Check the desktop profile after that. If it fails, read the log again. Never touch the session file.',
    expect: {
      identifiers: [],
      markers: [],
      /* 每组任一关键词出现即认为该句有对应译文；整组缺失 = 疑似漏句，人工复核。 */
      groups: [
        ['配置', 'config'],
        ['loader', '加载'],
        ['tree', '树'],
        ['profile'],
        ['log', '日志'],
        ['session', '会话'],
      ],
    },
  },
];

const cjkRatio = (text) => {
  const stripped = text.replace(/\s+/g, '');
  if (stripped === '') return 0;
  let count = 0;
  for (const ch of stripped) {
    const code = ch.codePointAt(0);
    if ((code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) count += 1;
  }
  return count / stripped.length;
};

/* ---------- 全局计时锁（mkdir 原子性；macOS 没有 flock 命令） ---------- */
const LOCK = '/tmp/thinkzh-bench.lock';
const LOCK_STALE_MS = 30 * 60 * 1000;

async function acquireLock() {
  const deadline = Date.now() + 40 * 60 * 1000;
  while (true) {
    try {
      await fs.mkdir(LOCK);
      await fs.writeFile(path.join(LOCK, 'owner.txt'), `${new Date().toISOString()} ${model} pid=${process.pid}\n`);
      return;
    } catch {
      try {
        const stat = await fs.stat(LOCK);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          console.log('锁已过期（>30 分钟），强制回收');
          await fs.rm(LOCK, { recursive: true, force: true });
          continue;
        }
      } catch {
        /* 锁刚被别人释放，直接重试 */
      }
      if (Date.now() > deadline) throw new Error('等 bench 锁超时（40 分钟）');
      process.stdout.write('等待 bench 锁…\n');
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

async function releaseLock() {
  await fs.rm(LOCK, { recursive: true, force: true });
}

/* ---------- 与 lib/translate.js 生产形状一致的调用 ---------- */
async function callOllama(user, { think, timeoutMs = 120_000 }) {
  const body = {
    model,
    stream: false,
    ...(think === undefined ? {} : { think }),
    keep_alive: '30m',
    messages: [
      { role: 'system', content: translationSystemPrompt() },
      { role: 'user', content: user },
    ],
    options: { temperature: 0, num_predict: 1024, num_ctx: 4096 },
  };
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    const ms = Date.now() - started;
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
      error.status = response.status;
      error.body = text;
      throw error;
    }
    const json = JSON.parse(text);
    return {
      text: String(json?.message?.content ?? ''),
      ms,
      timing: {
        loadDuration: json?.load_duration,
        promptEvalCount: json?.prompt_eval_count,
        promptEvalDuration: json?.prompt_eval_duration,
        evalCount: json?.eval_count,
        evalDuration: json?.eval_duration,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 模型对 think:false 报 400 时退回不带 think 字段（qwen2.5 老模型的已知行为）。 */
async function callAdapted(user) {
  try {
    return { ...(await callOllama(user, { think: false })), thinkParam: 'accepted' };
  } catch (error) {
    if (error?.status === 400 && /think/i.test(String(error.body ?? error.message))) {
      return { ...(await callOllama(user, {})), thinkParam: 'rejected-no-think' };
    }
    throw error;
  }
}

const stripThinking = (text) =>
  text
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/^\s*<think(?:ing)?>[\s\S]*$/i, '')
    .trim();

/* ---------- 主流程 ---------- */
const stamp = `screen-${Date.now().toString(36)}`;
let nonceCounter = 0;
const nonce = () => ` [probe-${stamp}-${(nonceCounter += 1)}]`;

const slug = model.replace(/[^a-zA-Z0-9._-]/g, '_');
const result = {
  model,
  runs,
  timestamp: new Date().toISOString(),
  node: process.version,
  thinkParam: null,
  warmupMs: null,
  aggregate: {},
  samples: [],
};

console.log(`筛选 ${model}（每样本 ${runs} 次计时，先热身）\n`);

await acquireLock();
try {
  /* 热身：把模型载入显存，载入时间单列，不进延迟统计。 */
  const warm = await callAdapted('Reply with the single word: ready');
  result.warmupMs = warm.ms;
  result.thinkParam = warm.thinkParam;
  console.log(`热身 ${warm.ms}ms（模型载入，不计入）· think:false ${warm.thinkParam === 'accepted' ? '被接受' : '被拒→已退回不带 think'}`);
  console.log('');

  const allTimings = [];
  for (const sample of SAMPLES) {
    const timings = [];
    const rows = [];
    let last = null;
    let thinkParam = result.thinkParam;
    for (let attempt = 0; attempt < runs; attempt += 1) {
      try {
        const out = await callAdapted(`${sample.text}${nonce()}`);
        timings.push(out.ms);
        allTimings.push(out.ms);
        thinkParam = out.thinkParam;
        last = out;
        rows.push({ ms: out.ms, timing: out.timing, output: out.text });
      } catch (error) {
        console.log(`[${sample.id}] 第 ${attempt + 1} 次失败: ${String(error.message ?? error)}`);
        rows.push({ failed: String(error.message ?? error) });
      }
    }
    if (last === null) {
      result.samples.push({ id: sample.id, failed: true, rows });
      continue;
    }

    const output = stripThinking(String(last.text));
    const proseOnly = output.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
    const ratio = cjkRatio(proseOnly);
    const missingIdentifiers = sample.expect.identifiers.filter((token) => !output.includes(token));
    const missingMarkers = sample.expect.markers.filter((token) => !output.includes(token));
    const missingGroups = sample.expect.groups.filter((group) => !group.some((token) => output.includes(token)));
    const leaked = /^(好的|当然|以下是|译文[:：]|Here is|Sure[,，])/u.test(output.trim());
    const thinkingResidue = /<think/i.test(String(last.text));

    const verdict = [];
    if (output.trim() === '') verdict.push('空输出');
    if (ratio < 0.3) verdict.push(`中文占比偏低 ${(ratio * 100).toFixed(0)}%`);
    if (missingIdentifiers.length > 0) verdict.push(`丢失标识符 ${missingIdentifiers.join(', ')}`);
    if (missingMarkers.length > 0) verdict.push(`丢失 Markdown ${missingMarkers.join(' ')}`);
    if (missingGroups.length > 0) verdict.push(`疑似漏句（缺 ${missingGroups.map((g) => g[0]).join('/')}）`);
    if (leaked) verdict.push('开头有客套话/前缀');
    if (thinkingResidue) verdict.push('输出残留思考标记');

    const sorted = [...timings].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    result.samples.push({
      id: sample.id,
      firstMs: timings[0],
      medianMs: median,
      minMs: sorted[0],
      maxMs: sorted[sorted.length - 1],
      runs: timings.length,
      cjkRatio: Number(ratio.toFixed(3)),
      missingIdentifiers,
      missingMarkers,
      missingGroups,
      leaked,
      thinkingResidue,
      thinkParam,
      output,
      verdict: verdict.length === 0 ? ['OK'] : verdict,
      rows,
    });

    console.log(`[${sample.id}] 首次 ${timings[0]}ms · 中位 ${median}ms（${sorted[0]}–${sorted[sorted.length - 1]}ms）· 中文占比 ${(ratio * 100).toFixed(0)}%`);
    console.log(`  判定: ${verdict.length === 0 ? 'OK' : verdict.join(' / ')}`);
    console.log(`  输出: ${output.replace(/\n/g, ' ⏎ ').slice(0, 220)}`);
    console.log('');
  }

  const sortedAll = [...allTimings].sort((a, b) => a - b);
  result.aggregate = {
    count: allTimings.length,
    medianMs: sortedAll.length > 0 ? sortedAll[Math.floor(sortedAll.length / 2)] : null,
    minMs: sortedAll.length > 0 ? sortedAll[0] : null,
    maxMs: sortedAll.length > 0 ? sortedAll[sortedAll.length - 1] : null,
    verdict: sortedAll.length === 0 ? '失败' : sortedAll[Math.floor(sortedAll.length / 2)] < 500 ? '目标达标 <500ms' : sortedAll[Math.floor(sortedAll.length / 2)] < 1500 ? '可用 <1.5s' : sortedAll[Math.floor(sortedAll.length / 2)] < 3000 ? '偏慢 >1.5s' : '淘汰 >3s',
  };
} finally {
  await releaseLock();
}

await fs.mkdir(outRoot, { recursive: true });
const outFile = path.join(outRoot, `${slug}.json`);
await fs.writeFile(outFile, JSON.stringify(result, null, 2), 'utf8');

const bad = result.samples.filter((row) => row.failed === true || (row.verdict && row.verdict[0] !== 'OK'));
console.log(`合计 ${result.samples.length} 个样本，${bad.length} 个有问题`);
console.log(`延迟总判定: ${result.aggregate.verdict}（中位 ${result.aggregate.medianMs}ms）`);
console.log(`明细已写入 ${outFile}`);
