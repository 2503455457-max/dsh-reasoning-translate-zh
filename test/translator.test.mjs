/**
 * Translator behaviour test: chunking, caching and the "never pay twice for the
 * same sentence" property, driven by a fake engine that counts its calls.
 */

import assert from 'node:assert/strict';
import { TranslationCache, createTranslator } from '../lib/translator.js';

/** Fake engine that upper-cases and records every fragment it is asked for. */
function fakeEngine() {
  const calls = [];
  return {
    calls,
    id: 'fake',
    label: 'Fake',
    async chat({ user }) {
      calls.push(user);
      return `【${user}】`;
    },
  };
}

const options = { skipChinese: true, enabled: true, minChars: 1 };

/** A memory-only cache: no file argument means nothing is ever written to disk. */
const freshCache = () => new TranslationCache(500);

/** Long enough to fill one batch on its own (BATCH_CHARS is 420). */
const LONG_A = `Alpha ${'a'.repeat(200)} ends here.`;
const LONG_B = `Beta ${'b'.repeat(200)} ends here.`;
const LONG_C = `Gamma ${'c'.repeat(200)} ends here.`;
const LONG_D = `Delta ${'d'.repeat(200)} ends here.`;

// --- complete sentences are translated once and cached ----------------------
{
  const engine = fakeEngine();
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), ...options });
  const first = await translator.translate({ text: `${LONG_A} ${LONG_B} ${LONG_C} Partial tail` });
  assert.equal(first.fragments.length, 3, JSON.stringify(first.fragments.map((f) => f.source.slice(0, 12))));
  assert.equal(first.fragments[0].source, `${LONG_A}${LONG_B}`);
  assert.equal(first.fragments[1].source, LONG_C);
  assert.equal(first.fragments.at(-1).tail, true);
  const callsAfterFirst = engine.calls.length;
  assert.equal(callsAfterFirst, 3, 'two batches plus the tail');

  // The same text again: everything is served from the cache.
  const again = await translator.translate({ text: `${LONG_A} ${LONG_B} ${LONG_C} Partial tail` });
  assert.equal(again.text, first.text);
  assert.equal(engine.calls.length, callsAfterFirst, 'repeating the same text must not call the engine');
}

// --- a growing tail must not re-translate settled sentences -----------------
{
  const engine = fakeEngine();
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), ...options });
  await translator.translate({ text: `${LONG_A} ${LONG_B} ${LONG_C} Partial` });
  const settledCalls = engine.calls.length;
  await translator.translate({ text: `${LONG_A} ${LONG_B} ${LONG_C} ${LONG_D} Partial again` });
  const newCalls = engine.calls.slice(settledCalls);
  assert.deepEqual(
    newCalls,
    [LONG_D, 'Partial again'],
    `expected only the new sentence plus the new tail, got ${JSON.stringify(newCalls.map((c) => c.slice(0, 12)))}`,
  );
}

// --- a Chinese source is skipped entirely ----------------------------------
{
  const engine = fakeEngine();
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), ...options });
  const result = await translator.translate({ text: '这是一段中文推理，不需要翻译。' });
  assert.equal(result.skipped, 'already-chinese');
  assert.equal(engine.calls.length, 0);
}

// --- disabled translation calls nothing ------------------------------------
{
  const engine = fakeEngine();
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), enabled: false, skipChinese: true });
  const result = await translator.translate({ text: 'Translate me please.' });
  assert.equal(result.skipped, 'disabled');
  assert.equal(engine.calls.length, 0);
}

// --- code fences are carried over untouched --------------------------------
{
  const engine = fakeEngine();
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), ...options });
  const result = await translator.translate({ text: 'Run this command.\n```bash\nnpm run build\n```\n' });
  assert.equal(result.text.includes('```bash'), true, `fence lost: ${JSON.stringify(result.text)}`);
  assert.equal(result.text.includes('npm run build'), true, `code lost: ${JSON.stringify(result.text)}`);
}

// --- mixed Chinese + English: keep Chinese verbatim, translate the English, lose nothing ---
{
  const calls = [];
  const engine = {
    async chat({ user }) {
      calls.push(user);
      return `[译]${user}`;
    },
  };
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), ...options });
  const source = '先检查配置。Then restart the host and confirm the plugin loads.';
  const result = await translator.translate({ text: source });
  assert.equal(calls.length, 1, `only the English fragment may reach the engine: ${JSON.stringify(calls)}`);
  assert.equal(calls[0].includes('先检查配置'), false, 'a Chinese fragment must never be sent to the engine');
  assert.equal(result.text.includes('先检查配置。'), true, 'the Chinese sentence must survive verbatim');
  assert.equal(result.text.includes('restart the host'), true, 'the English sentence must still be translated');
  assert.equal(result.coveredLength, source.length, 'the whole row must be reported as covered');
}

// --- an echoed answer is rejected by the sanitizer but the text must not vanish ---
{
  const engine = { async chat({ user }) { return user; } }; // echo -> sanitizeTranslation returns null
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), ...options });
  const source = 'Only English here, and the engine just echoes it back unchanged.';
  const result = await translator.translate({ text: source, streaming: false });
  assert.equal(result.text.includes('Only English here'), true, `content must be preserved, got: ${result.text}`);
}

// --- a purely Chinese row skips the engine entirely ---
{
  const calls = [];
  const engine = { async chat({ user }) { calls.push(user); return '不该被调用'; } };
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), ...options });
  const result = await translator.translate({ text: '这是一段完全是中文的思考过程，不需要翻译。' });
  assert.equal(calls.length, 0, 'a Chinese row must not call the engine');
  assert.equal(result.skipped, 'already-chinese');
}

console.log('translator.test.mjs OK');

// --- omission is NOT retried; it is reported ---------------------------------
{
  // Measured reality: a translation that drops a sentence lands at a unit ratio the
  // engine also produces honestly, so the translator must not "fix" it. It records
  // the ratio instead, and the dropped sentence simply has no Chinese that round.
  const calls = [];
  const logs = [];
  const engine = {
    id: 'omitter',
    label: 'Omitter',
    async chat({ user }) {
      calls.push(user);
      return '用户希望把推理文本翻译成中文。';
    },
  };
  const translator = createTranslator({
    engine,
    systemPrompt: 'x',
    cache: freshCache(),
    log: (message) => logs.push(message),
    ...options,
  });
  const result = await translator.translate({
    text: 'The user wants the reasoning text translated into Chinese. Let me check the slot registry first. The session log must stay untouched.',
  });
  assert.equal(calls.length, 1, 'an omission must not trigger a second model call');
  assert.equal(result.fragments.every((fragment) => fragment.text.trim() !== ''), true);
  assert.equal(
    logs.some((message) => message.includes('low output ratio')),
    true,
    `a suspicious ratio must be logged: ${JSON.stringify(logs)}`,
  );
}

{
  // A healthy translation must not be reported.
  const logs = [];
  const engine = {
    id: 'healthy',
    label: 'Healthy',
    async chat() {
      return '用户希望把推理文本翻译成中文。先检查一下 slot registry。会话日志必须保持原样。';
    },
  };
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), log: (m) => logs.push(m), ...options });
  await translator.translate({
    text: 'The user wants the reasoning text translated into Chinese. Let me check the slot registry first. The session log must stay untouched.',
  });
  assert.deepEqual(logs, [], `a healthy ratio must stay quiet: ${JSON.stringify(logs)}`);
}

// --- while streaming, the unfinished tail is not translated -----------------
/* Field measurement (2026-10-21): a local model sat at ~95% GPU for as long as
   anything streamed. Cause: every tick re-translated the growing tail, which is new
   text every time, so one full model call per tick. While streaming only completed
   sentences may be translated; the tail waits until the row stops growing. */
{
  const engine = fakeEngine();
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), ...options });
  const text = `${LONG_A} ${LONG_B} ${LONG_C} An unfinished tail that keeps growing`;

  const streaming = await translator.translate({ text, streaming: true });
  assert.equal(streaming.fragments.some((f) => f.tail === true), false, 'no tail fragment while streaming');
  assert.equal(streaming.fragments.length, 2, 'only the two completed batches');
  assert.equal(streaming.coveredLength < text.length, true, 'a partial translation must report a shorter coverage');
  assert.equal(
    streaming.coveredLength,
    text.length - ' An unfinished tail that keeps growing'.length,
    'coverage must stop exactly where the unfinished sentence starts',
  );
  const callsWhileStreaming = engine.calls.length;

  const settled = await translator.translate({ text, streaming: false });
  assert.equal(settled.fragments.at(-1).tail, true, 'the tail is translated once the row settles');
  assert.equal(settled.coveredLength, text.length, 'a settled translation covers the whole row');
  assert.equal(engine.calls.length, callsWhileStreaming + 1, 'settling costs exactly one more call');

  /* And nothing is re-paid when the settled text is asked for again. */
  const after = engine.calls.length;
  await translator.translate({ text, streaming: false });
  assert.equal(engine.calls.length, after, 'a settled row is fully cached');
}

// --- failing engine opens the breaker instead of queueing forever ------------
/* When the engine is wedged every queued request adds latency to all others. After a
   few consecutive failures the translator must stop calling it for a cooldown and
   answer `skipped: 'circuit-open'` immediately. */
{
  let calls = 0;
  const engine = {
    id: 'broken',
    label: 'Broken',
    async chat() {
      calls += 1;
      throw new Error('engine down');
    },
  };
  const translator = createTranslator({ engine, systemPrompt: 'x', cache: freshCache(), ...options });
  let threw = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await translator.translate({ text: `${LONG_A} attempt ${attempt}.` });
    } catch {
      threw += 1;
    }
  }
  assert.equal(threw, 3, 'failures must surface to the caller');
  assert.equal(calls, 3, 'one engine call per failed attempt');
  assert.equal(translator.circuitState().open, true, 'the breaker must open after the threshold');

  const before = calls;
  const skipped = await translator.translate({ text: `${LONG_B} while open.` });
  assert.equal(calls, before, 'an open breaker must not touch the engine');
  /* Behaviour change in 0.2.6: the row is kept verbatim instead of coming back empty,
     because an empty answer used to swallow the clause on screen. */
  assert.equal(skipped.fragments.length, 1, 'the source must be kept, not dropped');
  assert.equal(skipped.fragments[0].untranslated, true, 'the kept fragment is marked untranslated');
  assert.equal(skipped.fragments[0].text.includes('while open.'), true);
  assert.equal(translator.circuitState().retryInMs > 0, true, 'the breaker reports when it retries');
}

console.log('translator ratio reporting OK');
