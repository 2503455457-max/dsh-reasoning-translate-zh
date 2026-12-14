/**
 * dsh-think-zh — browser half (source form).
 *
 * `scripts/build-client.mjs` wraps this file in the `__ModuleLoader__.load({ id,
 * factory })` envelope the DSH web shell expects and writes `lib/client.js`.
 *
 * Strategy: never touch the DOM and never touch Session state. Instead this
 * shadows the `assistant-step` entry of the keyed slot `conversation.chat.node`
 * at a lower priority — the slot registry renders the lowest priority of a cell
 * — and wraps the built-in renderer. The node handed to the built-in is a copy
 * whose reasoning blocks are replaced by (translation, original) pairs; every
 * other block, plus answer text, images, tool rows and turn-process state, is
 * passed through untouched.
 */

import React from 'react';
import { createRoot } from 'react-dom/client';
import { DisclosureRow, IconThinkOutlineRegular, MarkdownText, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives';

const API = '/dsh-think-zh';
const SLOT = 'conversation.chat.node';
const KEY = 'assistant-step';
/**
 * DSH 0.2.1 moved the reasoning body into its own slot and made `renderSlot` a
 * required prop of any entry that declares children. Shadowing the node entry
 * therefore throws `renderSlot is not a function` there (see the 2026-10-18 crash
 * log), and the slot system silently falls back to the built-in English renderer.
 * 0.2.1's supported way in is this child slot, whose default entry sits at
 * priority 100 — lowest priority renders, so 0 wins.
 */
const BODY_SLOT = 'conversation.chat.reasoning.body';
/** Assistant image blocks are rendered through this child slot by the built-in view. */
const IMAGES_SLOT = 'conversation.chat.message.images';

/**
 * How often an actively streaming row may ask for a fresh translation.
 *
 * Raised from 450ms: a single streaming row was being sampled ~2x/second, and with
 * several rows that kept a 1.5B local model at ~95% GPU for as long as anything
 * streamed. 1200ms halves the request volume while still following the stream.
 */
const TICK_MS = 1200;
/** Extra source characters that must accumulate before another request. */
const MIN_GROWTH = 60;
/** CJK share above which a source counts as already Chinese. */
/* Skip the request only for rows that are essentially Chinese. Mixed rows (mostly
   Chinese with an English clause) must still be sent: the host keeps Chinese fragments
   verbatim and translates the English ones. */
const CJK_RATIO = 0.8;

/** Defaults; the host is authoritative and replaces these on load. */
const runtime = {
  config: { enabled: true, showOriginal: true, defaultOpenOriginal: false, minChars: 40, engine: 'dsh' },
  engine: null,
  error: null,
};

/** `nodeKey@sourceLength` -> translated fragments, so remounts cost nothing. */
const translationCache = new Map();
const CACHE_LIMIT = 240;
/**
 * Per-identity sorted list of covered source lengths.
 *
 * Lookups used to scan `length` entries downward on every render — for a 3000-char
 * reasoning block that is 3000 Map lookups per block per frame, and with dozens of
 * blocks this showed up as the renderer helper process burning ~30% CPU while a reply
 * streamed. A sorted index turns each lookup into a binary search.
 */
const translationIndex = new Map();

/** First position where `value` can be inserted, keeping the array sorted. */
function lowerBound(array, value) {
  let low = 0;
  let high = array.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (array[mid] < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/* -------------------------------------------------------------- utilities -- */

function cjkRatio(text) {
  const stripped = String(text ?? '').replace(/\s+/g, '');
  if (stripped === '') return 0;
  let count = 0;
  for (const ch of stripped) {
    const code = ch.codePointAt(0);
    if ((code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) count += 1;
  }
  return count / stripped.length;
}

/**
 * Block substitution, kept pure so it can be tested without React or the DOM.
 * Reasoning blocks that already have a translation are swapped for a block that
 * carries the Chinese text in `text` (the built-in renderer uses that field for
 * its own summary line) and keeps the English source in `english`.
 *
 * @param blocks - the assistant node's block list
 * @param nodeKey - node key used to build each block's stable identity
 * @param lookup - `(identity, sourceLength) => translation | undefined`
 * @returns the new block array plus the translated block list, or null when
 *          nothing could be translated yet
 */
/**
 * First complete sentence(s) of a reasoning row, used for the collapsed summary line.
 *
 * The summary must be cheap: translating the whole block just to show one line is what
 * kept a local model saturated. Only complete sentences qualify — an unfinished tail
 * changes on every tick and would re-translate the same prefix forever.
 *
 * @param text - reasoning text so far
 * @param minChars - minimum length before a returned summary is worth translating
 * @param limit - hard cap so a single huge sentence cannot dominate a request
 * @returns the stable prefix, or '' while no complete sentence exists yet
 */
export function firstCompleteSummary(text, minChars = 40, limit = 320) {
  const source = String(text ?? '');
  let end = 0;
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index];
    const boundary =
      ch === '\n' ||
      ('.!?。！？'.includes(ch) && (index + 1 >= source.length || /\s/.test(source[index + 1])));
    if (!boundary) continue;
    end = index + 1;
    if (end >= minChars) break;
  }
  if (end < minChars) return '';
  return source.slice(0, Math.min(end, limit));
}

/**
 * Replace reasoning blocks with their translated summary.
 *
 * Only `text` is replaced (that is what the collapsed line shows); the full English
 * source is kept on the block so the expanded body can translate it lazily.
 *
 * @param blocks - node blocks
 * @param nodeKey - node identity base
 * @param lookup - (identity, length) => translated text | undefined
 * @returns `{ blocks, translated }` or null when nothing is translated yet
 */
export function substituteSummaries(blocks, nodeKey, lookup) {
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  const translated = [];
  let touched = false;
  const next = blocks.map((block, index) => {
    if (block?.kind !== 'reasoning') return block;
    const source = String(block.text ?? '');
    if (source.trim() === '') return block;
    const identity = `${nodeKey}#${index}`;
    const summarySource = firstCompleteSummary(source);
    if (summarySource === '') return block;
    const chinese = lookup(`${identity}#sum`, summarySource.length);
    if (chinese === undefined || chinese === '') return block;
    touched = true;
    const swapped = {
      kind: 'reasoning',
      text: chinese,
      english: source,
      chinese,
      identity,
      summarySource,
      translated: true,
    };
    translated.push(swapped);
    return swapped;
  });
  return touched ? { blocks: next, translated } : null;
}

/**
 * Newest translation at or below the current source length. Reasoning only ever
 * grows, and the request is debounced, so the tail can jump several characters
 * between two renders; searching downwards keeps such a jump covered.
 *
 * @param identity - stable key for the reasoning block
 * @param length - current source length
 */
export function newestTranslation(identity, length) {
  const hit = lookupTranslation(identity, length);
  return hit === undefined ? undefined : hit.text;
}

/**
 * Newest cached translation at or below `length`, together with the source length it
 * actually covers.
 *
 * While a row is streaming the host deliberately leaves the unfinished sentence
 * untranslated, so a cached value can cover less than the current text. Callers need
 * that coverage both to decide whether more work is pending and to avoid presenting a
 * partial translation as if it were complete.
 *
 * @param identity - stable key for the reasoning block
 * @param length - current source length
 * @returns the translation and its coverage, or undefined when nothing is cached
 */
export function lookupTranslation(identity, length) {
  const sizes = translationIndex.get(identity);
  if (sizes === undefined) return undefined;
  /* Last covered length at or below the current one; walk down only while entries
     are empty (a value is never stored empty, so this normally runs once). */
  for (let index = lowerBound(sizes, length + 1) - 1; index >= 0; index -= 1) {
    const size = sizes[index];
    const hit = translationCache.get(`${identity}@${size}`);
    if (hit !== undefined && hit !== '') return { text: hit, size };
  }
  return undefined;
}

/**
 * Remember a translation for one source length, evicting the oldest entry past
 * the cap.
 *
 * @param identity - stable key for the reasoning block
 * @param length - source length the translation covers
 * @param value - translated text
 */
export function rememberTranslation(identity, length, value) {
  translationCache.set(`${identity}@${length}`, value);
  const sizes = translationIndex.get(identity);
  if (sizes === undefined) {
    translationIndex.set(identity, [length]);
  } else {
    const at = lowerBound(sizes, length);
    if (sizes[at] !== length) sizes.splice(at, 0, length);
  }
  while (translationCache.size > CACHE_LIMIT) {
    const oldest = translationCache.keys().next().value;
    translationCache.delete(oldest);
    const split = oldest.lastIndexOf('@');
    if (split < 0) continue;
    const owner = oldest.slice(0, split);
    const size = Number(oldest.slice(split + 1));
    const owned = translationIndex.get(owner);
    if (owned === undefined) continue;
    const index = lowerBound(owned, size);
    if (owned[index] === size) owned.splice(index, 1);
    if (owned.length === 0) translationIndex.delete(owner);
  }
  for (const listener of translationListeners) {
    try {
      listener(identity);
    } catch {
      /* a broken subscriber must not break caching */
    }
  }
}

/**
 * Notification hook for freshly cached translations.
 *
 * Without it a settled reasoning row never re-renders: the translation arrives after
 * the row stopped streaming, the cache is updated, and nothing tells React to look
 * again — so the row keeps showing English forever (observed 2026-10-22: requests
 * flowing at ~2/s while every visible summary stayed English). Subscribers are keyed
 * by identity so only the rows that gained a translation re-render.
 */
const translationListeners = new Set();

/**
 * Subscribe to translation arrivals.
 *
 * @param listener - called with the identity that just gained a translation
 * @returns unsubscribe
 */
/**
 * Rows whose translation is currently failing (engine down, breaker open).
 *
 * Without this the UI silently shows English and the user cannot tell "still
 * translating" from "broken". Shadow subscribes and prefixes those rows with a
 * visible marker.
 */
const translationErrors = new Map();
const translationErrorListeners = new Set();

/**
 * Record (or clear) the failure state of one row.
 * @param identity - row identity (the summary identity)
 * @param message - error text, or null/'' to clear
 */
export function noteTranslationError(identity, message) {
  const next = message === null || message === undefined || message === '' ? undefined : String(message);
  const previous = translationErrors.get(identity);
  if (next === undefined) {
    if (previous === undefined) return;
    translationErrors.delete(identity);
  } else {
    if (previous === next) return;
    translationErrors.set(identity, next);
  }
  for (const listener of translationErrorListeners) {
    try {
      listener(identity);
    } catch {
      /* a broken subscriber must not break translation */
    }
  }
}

/** Current failure text for one row, if any. */
export function translationErrorOf(identity) {
  return translationErrors.get(identity);
}

/** Subscribe to failure-state changes; returns an unsubscribe function. */
export function subscribeTranslationErrors(listener) {
  translationErrorListeners.add(listener);
  return () => translationErrorListeners.delete(listener);
}

export function subscribeTranslations(listener) {
  translationListeners.add(listener);
  return () => translationListeners.delete(listener);
}

async function requestJson(path, init) {
  const response = await fetch(`${API}${path}`, init);
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  return text === '' ? {} : JSON.parse(text);
}

function post(path, body, signal) {
  return requestJson(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** Fire-and-forget diagnostics so a headless check can confirm the shadow ran. */
function report(message) {
  try {
    void post('/log', { level: 'info', message: String(message) }).catch(() => {});
  } catch {
    /* diagnostics only */
  }
}

/** English fallback for Markdown chrome; the locale seat overrides it. */
const FALLBACK_LABELS = {
  code: { copyLabel: 'Copy', copiedLabel: 'Copied', toolbarLabels: { codeLabel: 'Code', wrapLabel: 'Wrap lines', unwrapLabel: 'Unwrap lines' } },
  footnotes: 'Footnotes',
};

function markdownLabels(t) {
  if (typeof t !== 'function') return FALLBACK_LABELS;
  try {
    return {
      code: {
        copyLabel: t('copy'),
        copiedLabel: t('copied'),
        toolbarLabels: { codeLabel: t('codeBlock.title'), wrapLabel: t('codeBlock.wrap'), unwrapLabel: t('codeBlock.unwrap') },
      },
      footnotes: t('markdown.footnotes'),
    };
  } catch {
    return FALLBACK_LABELS;
  }
}

/* ------------------------------------------------------------------- data -- */

/**
 * Ask the host for the Chinese rendering of a growing source, debounced and
 * cached. The request is keyed on the source length, so a translation arriving
 * does not cancel and reschedule the debounce; a short source may skip a length
 * or two and still be covered by {@link newestTranslation}.
 *
 * @param text - reasoning text received so far
 * @param identity - stable key for this reasoning block
 */
function useTranslation(text, identity, streaming) {
  const length = text.length;
  const streamingRef = React.useRef(streaming === true);
  streamingRef.current = streaming === true;
  const [state, setState] = React.useState(() => {
    const cached = newestTranslation(identity, length);
    return cached === undefined ? { text: '', error: null, busy: false } : { text: cached, error: null, busy: false };
  });
  const stateRef = React.useRef(state);
  stateRef.current = state;
  const timerRef = React.useRef(null);
  const abortRef = React.useRef(null);
  const textRef = React.useRef(text);
  textRef.current = text;
  // Length of the source covered by the last request that was actually sent, so the
  // scheduler can tell "still growing" from "stalled". This declaration was missing
  // in the 2026-10-10 build: the timer callback then threw
  // `ReferenceError: sentRef is not defined` on every tick, which is the wall of
  // repeated errors in the 2026-10-18 renderer crash log.
  const sentRef = React.useRef(0);
  /** True while this row's single in-flight request is being served. */
  const inFlightRef = React.useRef(false);

  React.useEffect(() => {
    if (runtime.config.enabled === false) return undefined;
    const source = textRef.current;
    if (source.trim().length < (runtime.config.minChars ?? 40)) return undefined;
    if (cjkRatio(source) >= CJK_RATIO) return undefined;

    const streamingNow = streaming === true;
    const cached = lookupTranslation(identity, length);
    if (cached !== undefined) {
      if (stateRef.current.text !== cached.text) {
        setState({ text: cached.text, error: null, busy: false, at: cached.size });
      }
      /* Settled and fully covered: there is nothing left to translate. A settled row
         that is only partially covered still needs its tail, so it must not return. */
      if (!streamingNow && cached.size >= length) return undefined;
      /* Streaming: another request is pointless until enough new text arrived. */
      if (streamingNow && length - cached.size < MIN_GROWTH) return undefined;
    }
    if (timerRef.current !== null) return undefined;
    /* No cache yet, or a settled row with an uncovered tail: request immediately once
       the debounce window allows it. */
    if (cached === undefined && stateRef.current.text !== '' && length - (stateRef.current.at ?? 0) < MIN_GROWTH) {
      return undefined;
    }

    /**
     * Trailing-edge debounce with back pressure.
     *
     * The send always reads `textRef.current` at fire time, so whatever arrived
     * while the timer was pending is included and the intermediate states are
     * simply never sent. A ceiling re-arms the timer while text keeps growing, so
     * a continuously streaming block is still sampled instead of starving until
     * the stream stops.
     *
     * The previous shape set the timer once and then returned early on every later
     * render (`if (timerRef.current !== null) return`), so during streaming it
     * either waited for a pause or throttled the next request against the length of
     * the last *completed* response. Measured effect: ~1.5s per call when idle, but
     * 50–85s per call while the transcript was actively streaming.
     */
    const send = () => {
      /* Single-flight per row: never abort-and-restart. Cancelling a request does not
         necessarily stop the inference behind it, so the old abort-and-resend shape
         could keep several generations alive at once. One request at a time per row
         means at most one generation per row, and the newest text goes out as soon as
         the current one finishes. */
      if (inFlightRef.current) return;
      const snapshot = textRef.current;
      if (snapshot.length < (runtime.config.minChars ?? 40)) return;
      sentRef.current = snapshot.length;
      inFlightRef.current = true;
      const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
      abortRef.current = controller;
      setState((previous) => ({ ...previous, busy: true, error: null }));
      const settle = () => {
        inFlightRef.current = false;
        if (textRef.current.length - sentRef.current >= MIN_GROWTH && timerRef.current === null) arm();
      };
      post(
        '/translate',
        { key: identity, text: snapshot, streaming: streamingRef.current },
        controller?.signal,
      )
        .then((payload) => {
          if (abortRef.current !== controller) return; // unmounted or superseded
          const translated = typeof payload?.text === 'string' ? payload.text : '';
          /* Key the cache by what the host actually covered: while streaming the
             unfinished sentence is left untranslated on purpose, so storing it under
             the full length would let a partial translation be shown as complete. */
          const covered =
            typeof payload?.coveredLength === 'number' ? payload.coveredLength : snapshot.length;
          if (translated !== '') rememberTranslation(identity, covered, translated);
          setState({ text: translated, error: payload?.error ?? null, busy: false, at: covered });
        })
        .catch((error) => {
          if (error?.name === 'AbortError') return;
          if (abortRef.current !== controller) return;
          setState((previous) => ({ ...previous, busy: false, error: String(error?.message ?? error) }));
        })
        .finally(settle);
    };

    /* Re-arm only when text actually grew since the last send, so a long stream is
       sampled (no starvation) while a stalled block costs exactly one request. */
    const arm = () => {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        send();
        if (textRef.current.length - sentRef.current >= MIN_GROWTH) arm();
      }, TICK_MS);
      timerRef.current?.unref?.();
    };
    arm();

    return undefined;
  }, [length, identity, streaming]);

  React.useEffect(() => () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    try {
      abortRef.current?.abort?.();
    } catch {
      /* ignore */
    }
  }, []);

  return state;
}

/* ------------------------------------------------------------------- view -- */

const subtleText = { color: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.9))', fontSize: '0.85em' };

/**
 * Shared open/anchor state between the header chip and the settings popout.
 *
 * Since v0.2.5 the entry lives in the header slot `conversation.session.header.actions`
 * while the popout stays portaled on `document.body` (the slot row clips overflow, so
 * the overlay cannot be its child). Two React trees therefore need one state home.
 */
const panelState = {
  open: false,
  anchor: null,
  listeners: new Set(),
  subscribe(fn) {
    panelState.listeners.add(fn);
    return () => panelState.listeners.delete(fn);
  },
  emit() {
    panelState.listeners.forEach((fn) => fn());
  },
  setOpen(value) {
    if (panelState.open === value) return;
    panelState.open = value;
    panelState.emit();
  },
  openAt(anchor) {
    panelState.anchor = anchor;
    panelState.open = true;
    panelState.emit();
  },
};

/** The English text the translation came from, collapsed by default. */
function OriginalReasoning({ text, labels, streaming }) {
  const [open, setOpen] = React.useState(runtime.config.defaultOpenOriginal === true);
  if (runtime.config.showOriginal === false) return null;
  return React.createElement(
    'div',
    { 'data-dsh-think-zh': 'en' },
    React.createElement(
      'button',
      {
        type: 'button',
        onClick: () => setOpen((value) => !value),
        style: {
          appearance: 'none',
          background: 'none',
          border: 'none',
          padding: '0 0 2px',
          margin: 0,
          cursor: 'pointer',
          color: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.9))',
          fontSize: '0.82em',
          textDecoration: 'underline dotted',
        },
      },
      open ? '收起英文原文' : `展开英文原文（${text.length} 字符）`,
    ),
    open
      ? React.createElement(
          'div',
          { style: { opacity: 0.7, paddingLeft: '8px', borderLeft: '2px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.3))', marginBottom: '4px' } },
          React.createElement(MarkdownText, { text, labels, variant: 'compact' }),
        )
      : null,
  );
}

/**
 * One reasoning block that keeps the built-in shape (`{kind:'reasoning', text}`)
 * so the built-in's own renderer, summary line and process-group visibility all
 * keep working, plus the Chinese translation we render beside it.
 */
/**
 * Drive the translation for one reasoning block.
 *
 * This exists because of a deadlock in the first shape: the only caller of
 * {@link useTranslation} was `TranslatedReasoningRow`, which renders *only when a
 * translation is already cached*. Nothing ever filled the cache, so `swap` stayed
 * null on every render, the built-in renderer was used forever, and the chat showed
 * English with no error anywhere.
 *
 * The hook must therefore run unconditionally, once per reasoning block, inside a
 * component that renders nothing. Its job is the request; the cache it fills is read
 * back by the substitution on the *next* render.
 *
 * @param props.block - `{ identity, english }` for one reasoning block
 * @returns null — this component exists only for its effect
 */
function TranslationFetcher({ block, streaming }) {
  useTranslation(String(block?.english ?? ''), block?.identity, streaming === true);
  return null;
}

/**
 * Body renderer handed to the built-in assistant-step view through `renderSlot`.
 *
 * DSH 0.2.1 made `renderSlot` a required prop of entries that declare child slots, and
 * the assistant-step entry declares `conversation.chat.reasoning.body`. A shadow entry
 * cannot declare those children again (the registry rejects re-declaration), so the
 * only way to shadow the node is to supply `renderSlot` ourselves. Without this the
 * built-in throws `renderSlot is not a function` and the slot system silently falls
 * back to the English renderer — exactly what the 2026-10-18 crash log shows.
 *
 * @param props.chinese - translated body text (already substituted)
 * @param props.english - original English source for the collapsible block
 * @param props.running - whether the block is still streaming
 * @param props.labels - markdown locale labels
 */
function TranslatedBody({ chinese, english, identity, running, labels }) {
  /* Lazily fetches the FULL translation, and only when it is mounted — which happens
     only for an expanded row. Collapsed rows never pay for their body. */
  const full = useTranslation(identity === undefined ? '' : english, identity ?? 'body:none', false);
  const fullText = full.text;
  const hasFull = identity !== undefined && fullText !== '' && fullText !== english;
  const bodyText = hasFull ? fullText : chinese;
  const showEnglish = runtime.config.showOriginal !== false;

  if (bodyText === '' || bodyText === english) {
    return React.createElement(MarkdownText, { text: english, streaming: running === true, labels, variant: 'compact' });
  }
  return React.createElement(
    'div',
    { 'data-dsh-think-zh': 'body' },
    React.createElement(MarkdownText, {
      text: bodyText,
      streaming: hasFull ? false : running === true,
      labels,
      variant: 'compact',
    }),
    showEnglish ? React.createElement(OriginalReasoning, { text: english }) : null,
  );
}

function translatedBlock(block, chinese) {
  return {
    kind: 'reasoning',
    // The built-in renderer derives its collapsed summary line from `text`, so
    // this field must carry the Chinese; `english` keeps the source it came from
    // and is what the disclosure expands to.
    text: chinese,
    english: String(block.text ?? ''),
    chinese,
    translated: true,
  };
}

/** Rebuild the reasoning disclosure’s own styles, which live in chat’s bundle. */
const THINK_CSS = {
  root: { display: 'flex', flexDirection: 'column' },
  row: { overflow: 'hidden' },
  leading: { flexShrink: 0 },
  title: { fontWeight: 400 },
  separator: { background: 'var(--dsw-alias-label-caption)', borderRadius: '1px', flex: 'none', width: '2px', height: '2px', margin: '0 8px' },
  summary: { minWidth: 0, fontSize: 'var(--dsh-content-font-size-secondary, 13px)', whiteSpace: 'nowrap', flex: 'auto', overflow: 'hidden' },
  summaryText: { textOverflow: 'ellipsis', display: 'block', overflow: 'hidden' },
  thinkBody: { padding: '4px 0 4px calc(22px + var(--dsh-content-font-delta, 0px))', minWidth: 0 },
};

/* --------------------------------------------------------------- install -- */

/**
 * Services this plugin needs from the client root context. Declared so cordis
 * waits for them before calling {@link apply} — the contract every shipped client
 * bundle uses (`inject` + `apply`); exporting `install` instead makes the shell
 * reject the module with
 * `invalid plugin, expect function or object with an "apply" method, received object`.
 */
export const inject = ['slots'];

/**
 * Mount the plugin: shadow the built-in `assistant-step` renderer and show the
 * settings chip. Called by cordis once `inject` is satisfied.
 *
 * @param ctx - client root context
 */
export function apply(ctx) {
  let dispose = null;
  let disposeChip = null;
  let attempts = 0;
  let builtin;

  const resolveBuiltin = () => {
    try {
      return ctx.slots.entries(SLOT).find((entry) => entry?.options?.key === KEY);
    } catch {
      return undefined;
    }
  };

  const start = () => {
    builtin = resolveBuiltin();
    if (builtin?.component === undefined) {
      attempts += 1;
      if (attempts === 1) report('waiting for the assistant-step renderer');
      if (attempts <= 100) setTimeout(start, 200);
      else report('gave up waiting for the assistant-step renderer');
      return;
    }
    const Builtin = builtin.component;
      /**
       * A throw anywhere inside the shadow makes the slot outlet fall back to the
       * built-in renderer with no visible error — which is how the plugin can look
       * "installed but dead". Render through a boundary that reports failures to the
       * host (/dsh-think-zh/log) so they can be diagnosed without a console.
       */
      /**
       * The slot outlet abdicates an entry for the rest of the session when its
       * render throws (0.3: reportEntryError(..., {abdicate:true})) and falls back to
       * the built-in renderer forever. This boundary catches failures from our
       * children (TranslationFetcher / TranslatedBody) before they reach the outlet,
       * reports the real message, and degrades to the built-in view for this node.
       */
      class ShadowFailureBoundary extends React.Component {
        constructor(props) {
          super(props);
          this.state = { failed: false };
        }

        static getDerivedStateFromError() {
          return { failed: true };
        }

        componentDidCatch(error, info) {
          try {
            this.props.onError(error, info);
          } catch {
            /* reporting must never throw */
          }
        }

        componentDidUpdate(previous) {
          /* A failed row retries as soon as its node data changes, so a transient
             error does not leave that row stuck in the English fallback. */
          if (this.state.failed && previous.resetKey !== this.props.resetKey) {
            this.setState({ failed: false });
          }
        }

        render() {
          return this.state.failed ? this.props.fallback : this.props.children;
        }
      }

      /**
       * Deliberately a class component: this path used to call hooks from a plain
       * helper, which only works while the entry renders inside the same React root.
       * Once the host rendered the node from a second root, hooks threw
       * "Invalid hook call" (#321) and every row silently fell back to English.
       * Class state needs no dispatcher, so it survives that.
       */
      class Shadow extends React.Component {
        constructor(props) {
          super(props);
          this.identities = new Set();
          this.offs = [];
          this.onTranslation = (identity) => {
            if (this.identities.has(identity)) this.forceUpdate();
          };
        }

        refreshIdentities() {
          const blocks = this.props?.node?.data?.blocks;
          const next = new Set();
          if (Array.isArray(blocks)) {
            blocks.forEach((block, index) => {
              /* Must match the identity the summary fetcher stores under (#sum). */
              if (block?.kind === 'reasoning') next.add(`${this.props?.node?.key ?? 'node'}#${index}#sum`);
            });
          }
          this.identities = next;
        }

        componentDidMount() {
          try {
            this.refreshIdentities();
            this.offs.push(subscribeTranslations(this.onTranslation));
            this.offs.push(subscribeTranslationErrors(this.onTranslation));
          } catch (error) {
            runtime.lastError = String(error?.stack ?? error);
            report(`shadow mount error: ${runtime.lastError}`);
          }
        }

        componentDidUpdate() {
          try {
            this.refreshIdentities();
          } catch (error) {
            runtime.lastError = String(error?.stack ?? error);
            report(`shadow update error: ${runtime.lastError}`);
          }
        }

        componentWillUnmount() {
          for (const off of this.offs) {
            try {
              off();
            } catch {
              /* ignore */
            }
          }
          this.offs = [];
        }

        fallbackElement() {
          const labels = markdownLabels(this.props?.t);
          return React.createElement(Builtin, {
            ...this.props,
            renderSlot: (key, owner) =>
              key === BODY_SLOT
                ? React.createElement(MarkdownText, {
                    text: String(owner?.text ?? ''),
                    streaming: owner?.running === true,
                    labels,
                    variant: 'compact',
                  })
                : null,
          });
        }

        render() {
          this.refreshIdentities();
          let body;
          try {
            body = renderShadow(this.props);
          } catch (error) {
            const detail = String(error?.stack ?? error?.message ?? error);
            runtime.lastError = detail;
            report(`shadow render error: ${detail}`);
            return this.fallbackElement();
          }
          return React.createElement(
            ShadowFailureBoundary,
            {
              onError: (error, info) => {
                const detail = `${String(error?.stack ?? error?.message ?? error)} | at ${String(info?.componentStack ?? '')}`;
                runtime.lastError = detail;
                report(`shadow child error: ${detail}`);
              },
              fallback: this.fallbackElement(),
              resetKey: `${this.props?.node?.key ?? 'node'}:${Array.isArray(this.props?.node?.data?.blocks) ? this.props.node.data.blocks.length : 0}`,
            },
            body,
          );
        }
      }

    const renderShadow = (props) => {
      const node = props?.node;
      const tSeat = props?.t;
      // Render counter, surfaced unconditionally so "never called" is distinguishable
      // from "called but nothing to show".
      runtime.renders = (runtime.renders ?? 0) + 1;
      if (runtime.renders === 1) report('shadow rendered its first node');
      runtime.lastBlocks = Array.isArray(node?.data?.blocks) ? node.data.blocks.length : -1;
      const labels = markdownLabels(tSeat);
      const blocks = node?.data?.blocks;
      /* Every entry receives this binding from the standard kit; the assistant image
         slot uses it to render through the official gallery factory. Captured so our
         own renderSlot can delegate instead of dropping assistant images. */
      const renderFactorySlot = props?.renderFactorySlot;
      if (runtime.config.enabled === false || !Array.isArray(blocks) || blocks.length === 0) {
        runtime.lastPath = 'passthrough-disabled-or-empty';
        /* 0.2.1 calls renderSlot for the body even while this plugin is off; without it
           the built-in throws and the slot system falls back to its own renderer. */
        const plainSlot = (key, owner) => {
          if (key === IMAGES_SLOT) {
            const factory = props?.renderFactorySlot;
            if (typeof factory !== 'function') return null;
            return factory('conversation.images.content', {
              images: owner?.images,
              loadImage: owner?.loadImage,
              align: owner?.align ?? 'start',
              ...(owner?.compact === undefined ? {} : { compact: owner.compact }),
              ...(owner?.thumbnail === undefined ? {} : { thumbnail: owner.thumbnail }),
            });
          }
          return key === BODY_SLOT
            ? React.createElement(MarkdownText, {
                text: String(owner?.text ?? ''),
                streaming: owner?.running === true,
                labels,
                variant: 'compact',
              })
            : null;
        };
        return React.createElement(Builtin, { ...props, renderSlot: plainSlot });
      }

      const streaming = node?.data?.status === 'running';
      const nodeKey = node?.key ?? 'node';
      const swap = substituteSummaries(blocks, nodeKey, newestTranslation);
      runtime.lastPath = swap === null ? 'no-summary-yet' : 'summary-translated';

      /* Summary fetchers: one per reasoning block, asking only for the stable prefix.
         This is what turns "translate everything, live" into "translate one short line
         per row", keeping a local model from being pinned at full load. */
      const bodyMap = new Map();
      const fetchers = [];
      blocks.forEach((block, index) => {
        if (block?.kind !== 'reasoning') return;
        const source = String(block.text ?? '');
        const identity = `${nodeKey}#${index}`;
        const swapped = swap === null ? undefined : swap.translated.find((item) => item.identity === identity);
        if (swapped !== undefined) bodyMap.set(String(swapped.text), { english: source, identity });
        const summarySource = firstCompleteSummary(source);
        if (summarySource === '') return;
        fetchers.push(
          React.createElement(TranslationFetcher, {
            key: `summary-${index}`,
            block: { identity: `${identity}#sum`, english: summarySource },
            streaming,
          }),
        );
      });

      const renderSlot = (key, owner) => {
        if (key === IMAGES_SLOT) {
          /* Delegate to the official gallery factory exactly like the built-in
             MessageImages entry — otherwise assistant image blocks vanish. */
          if (typeof renderFactorySlot !== 'function') return null;
          return renderFactorySlot('conversation.images.content', {
            images: owner?.images,
            loadImage: owner?.loadImage,
            align: owner?.align ?? 'start',
            ...(owner?.compact === undefined ? {} : { compact: owner.compact }),
            ...(owner?.thumbnail === undefined ? {} : { thumbnail: owner.thumbnail }),
          });
        }
        if (key !== BODY_SLOT) return null;
        const text = String(owner?.text ?? '');
        const entry = bodyMap.get(text);
        return React.createElement(TranslatedBody, {
          chinese: text,
          english: entry === undefined ? text : entry.english,
          identity: entry === undefined ? undefined : entry.identity,
          running: owner?.running === true || streaming,
          labels,
        });
      };

      /* Mark rows whose translation is currently failing, so "broken" is visible and
         distinguishable from "still translating". */
      const baseBlocks = swap === null ? blocks : swap.blocks;
      let markedBlocks = baseBlocks;
      blocks.forEach((block, index) => {
        if (block?.kind !== 'reasoning') return;
        const identity = `${nodeKey}#${index}`;
        const failure = translationErrorOf(`${identity}#sum`);
        if (failure === undefined) return;
        const alreadyTranslated = swap !== null && swap.translated.some((item) => item.identity === identity);
        if (alreadyTranslated) return;
        if (markedBlocks === baseBlocks) markedBlocks = baseBlocks.slice();
        markedBlocks[index] = { ...baseBlocks[index], text: `（${failure}）${String(block.text ?? '')}` };
      });
      const rendered = React.createElement(Builtin, {
        ...props,
        node: markedBlocks === blocks ? node : { ...node, data: { ...node.data, blocks: markedBlocks } },
        renderSlot,
      });
      return React.createElement(React.Fragment, null, rendered, fetchers);
    };

    const inject2 = (binding, actions) => {
      try {
        return typeof builtin.inject === 'function' ? builtin.inject(binding, actions) : {};
      } catch {
        return {};
      }
    };

    try {
      const all = ctx.slots.entries(SLOT);
      const winnersOf = () => {
        try {
          const winners = ctx.slots.entriesOfSlot(SLOT);
          return winners.map((entry) => `${entry?.options?.key ?? '?'}@${entry?.options?.priority ?? 0}`);
        } catch (error) {
          return [`entriesOfSlot failed: ${String(error?.message ?? error)}`];
        }
      };
      runtime.debug = {
        entriesBefore: all.length,
        winnersBefore: winnersOf(),
        hasSlotApi: {
          entries: typeof ctx.slots.entries,
          entriesOfSlot: typeof ctx.slots.entriesOfSlot,
          register: typeof ctx.slots.register,
          inject: typeof ctx.slots.inject,
        },
        builtinInject: typeof builtin.inject,
      };
      report(`pre-register: ${JSON.stringify(runtime.debug)}`);
      /* The assistant-step entry declares child slots from 0.2.1 on. Shadow entries
         cannot re-declare them, so Shadow supplies `renderSlot` itself (see
         TranslatedBody). The flag only records which contract this host has. */
      runtime.debug = {
        ...(runtime.debug ?? {}),
        modernRenderer: builtin?.options?.children !== undefined || builtin?.children !== undefined,
      };
      dispose = ctx.slots.register({ name: SLOT, key: KEY, priority: -1, locale: 'chat', inject: inject2 }, Shadow);
      runtime.debug.registered = typeof dispose;
      runtime.debug.entriesAfter = ctx.slots.entries(SLOT).length;
      runtime.debug.winnersAfter = winnersOf();
      runtime.debug.mineInEntries = ctx.slots.entries(SLOT).some((entry) => entry?.options?.key === KEY && (entry?.options?.priority ?? 0) === -1);
      report(`shadow registered (${JSON.stringify(runtime.debug)})`);
    } catch (error) {
      runtime.debug = { ...(runtime.debug ?? {}), registrationError: String(error?.message ?? error) };
      report(`shadow registration FAILED: ${String(error?.message ?? error)}`);
    }
  };

  /* Since v0.2.5 the settings entry is a chip in the header's official action row
     (`conversation.session.header.actions`), beside the built-in session chips.
     The popout itself stays portaled on document.body (see SettingsPopout). */
  const registerChip = () => {
    try {
      disposeChip = ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register(
          { name: 'conversation.session.header.actions', id: 'dsh-think-zh', order: 100, label: '思考翻译' },
          SettingsChip,
        ),
      );
      report('header chip registered');
    } catch (error) {
      report(`header chip registration failed: ${String(error?.message ?? error)}`);
    }
  };
  registerChip();

  // Cordis owns teardown: the returned disposer runs when the plugin unloads.
  ctx.effect(() => () => {
    try {
      dispose?.();
    } catch {
      /* already disposed */
    }
    try {
      if (typeof disposeChip === 'function') disposeChip();
      else if (typeof disposeChip?.dispose === 'function') disposeChip.dispose();
    } catch {
      /* already disposed */
    }
    /* Unmount the popout root so an HMR reload cannot orphan it (the v0.2.4
       floating button survived reloads this way and lingered on screen). */
    try {
      const root = mountPanel.root;
      if (root !== undefined) {
        mountPanel.root = undefined;
        mountPanel.done = false;
        root.unmount();
      }
      mountPanel.host?.remove?.();
      mountPanel.host = undefined;
    } catch {
      /* already disposed */
    }
  });

  void requestJson('/config', { cache: 'no-store' })
    .then((payload) => {
      if (payload?.config) runtime.config = { ...runtime.config, ...payload.config };
      runtime.engine = payload?.engine ?? null;
      runtime.error = payload?.error ?? null;
      try { globalThis.__dshThinkZh = runtime; } catch (e) { /* ignore */ }
      mountPanel();
      start();
    })
    .catch((error) => {
      runtime.error = String(error?.message ?? error);
      mountPanel();
      start();
    });
}

/* --------------------------------------------------------------- settings -- */

/**
 * Mount the settings popout once, into an element this plugin owns so React
 * never reconciles over nodes the shell created. The popout stays hidden until
 * the header chip opens it (panelState).
 *
 * Any `settings-host` left by a previous plugin instance (client-plugin HMR
 * re-runs apply() without a page reload) is removed first: its old floating
 * button would otherwise linger on screen forever.
 */
function mountPanel() {
  if (mountPanel.done === true) return;
  mountPanel.done = true;
  try {
    document.querySelectorAll('[data-dsh-think-zh="settings-host"]').forEach((node) => node.remove());
    const host = document.createElement('div');
    host.setAttribute('data-dsh-think-zh', 'settings-host');
    document.body.appendChild(host);
    mountPanel.host = host;
    const root = createRoot(host);
    root.render(React.createElement(SettingsPopout));
    mountPanel.root = root;
  } catch (error) {
    report(`settings panel mount failed: ${String(error?.message ?? error)}`);
  }
}

/**
 * The settings entry: one action chip in the header's official
 * `conversation.session.header.actions` row, styled to match the built-in
 * session chips (智能体团队 / 创造模式) — glyph + short label, quiet until
 * hovered. Clicking toggles the settings popout anchored below the chip.
 */
function SettingsChip() {
  const [hover, setHover] = React.useState(false);
  const [open, setOpen] = React.useState(panelState.open);
  /* Re-read runtime.config on any panel state change: saving "启用翻译" in the
     popout must fade the chip without a second click. */
  const [, bump] = React.useReducer((value) => value + 1, 0);
  React.useEffect(
    () =>
      panelState.subscribe(() => {
        setOpen(panelState.open);
        bump();
      }),
    [],
  );
  const disabled = runtime.config.enabled === false;
  return React.createElement(
    'button',
    {
      type: 'button',
      title: '思考中文翻译设置',
      'data-dsh-think-zh': 'settings-button',
      'aria-label': '思考中文翻译设置',
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
      onClick: (event) => {
        if (panelState.open) {
          panelState.setOpen(false);
          return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        panelState.openAt({ right: rect.right, bottom: rect.bottom });
      },
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        height: '26px',
        padding: '0 10px',
        margin: 0,
        borderRadius: '8px',
        border: 'none',
        background: hover || open ? 'var(--dsw-alias-bg-elevated, rgba(128,128,128,0.14))' : 'transparent',
        color: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.9))',
        cursor: 'pointer',
        fontSize: '12.5px',
        lineHeight: 1,
        opacity: disabled ? 0.4 : hover || open ? 1 : 0.62,
        transition: 'opacity 120ms ease, background 120ms ease',
      },
    },
    React.createElement('span', { 'aria-hidden': true, style: { fontSize: '12px', lineHeight: 1 } }, '文A'),
    '思考翻译',
  );
}

/**
 * The settings popout: opened by the header chip and anchored below it.
 * Portaled on document.body because the header action row clips its overflow —
 * a child overlay would be cut off. Form logic is unchanged from v0.2.4.
 */
function SettingsPopout() {
  const [open, setOpen] = React.useState(panelState.open);
  const [form, setForm] = React.useState({ ...runtime.config });
  const [status, setStatus] = React.useState('');
  /* Local Ollama tags: the model field becomes a filtered picker instead of a blank
     input the user has to remember exact tag names for. */
  const [models, setModels] = React.useState([]);

  React.useEffect(() => panelState.subscribe(() => setOpen(panelState.open)), []);
  React.useEffect(() => {
    if (form.engine !== 'ollama') return undefined;
    let alive = true;
    requestJson('/models', { cache: 'no-store' })
      .then((payload) => {
        if (alive && Array.isArray(payload?.models)) setModels(payload.models);
      })
      .catch(() => {
        /* typing a model name still works when the list is unavailable */
      });
    return () => {
      alive = false;
    };
  }, [form.engine]);

  /* Clicking anywhere outside the popout closes it. Presses on the chip are
     ignored here — the chip toggles by itself. */
  const popoutRef = React.useRef(null);
  React.useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => {
      if (popoutRef.current?.contains(event.target) === true) return;
      const chip = event.target instanceof Element ? event.target.closest('[data-dsh-think-zh="settings-button"]') : null;
      if (chip !== null) return;
      panelState.setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const load = () => {
    void requestJson('/config', { cache: 'no-store' })
      .then((payload) => {
        if (payload?.config) {
          runtime.config = { ...runtime.config, ...payload.config };
          setForm({ ...payload.config });
        }
        if (payload?.error) setStatus(`引擎不可用：${payload.error}`);
        else if (payload?.engine) setStatus(`引擎：${payload.engine.label}`);
      })
      .catch((error) => setStatus(String(error?.message ?? error)));
  };

  const save = (patch) => {
    const next = { ...form, ...patch };
    setForm(next);
    void post('/config', next)
      .then((payload) => {
        if (payload?.config) runtime.config = { ...runtime.config, ...payload.config };
        setStatus(payload?.error ? `引擎不可用：${payload.error}` : `已保存 · ${payload?.engine?.label ?? ''}`);
      })
      .catch((error) => setStatus(`保存失败：${String(error?.message ?? error)}`));
  };

  const row = (label, control) =>
    React.createElement(
      'label',
      { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', margin: '6px 0' } },
      React.createElement('span', null, label),
      control,
    );

  const toggle = (value, onChange) => React.createElement('input', { type: 'checkbox', checked: value, onChange: (event) => onChange(event.target.checked) });

  if (!open) return null;

  /* Anchor below the chip that opened the popout; fall back to the old corner
     position when the anchor is missing (e.g. opened before the chip rendered). */
  const anchor = panelState.anchor;
  const top = anchor === null ? 56 : anchor.bottom + 8;
  const left = anchor === null ? undefined : Math.max(12, anchor.right - 320);

  return React.createElement(
    'div',
    {
      ref: popoutRef,
      'data-dsh-think-zh': 'settings-panel',
      style: {
        position: 'fixed',
        top: `${top}px`,
        ...(left === undefined ? { right: '12px' } : { left: `${left}px` }),
        zIndex: 2147483000,
        width: '320px',
        maxHeight: 'calc(100vh - 96px)',
        overflow: 'auto',
        padding: '12px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.4))',
        background: 'var(--dsw-alias-bg-base, #ffffff)',
        color: 'var(--dsw-alias-label-primary, #111111)',
        boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
        fontSize: '13px',
      },
    },
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' } },
      React.createElement('strong', null, '思考中文翻译'),
      React.createElement('button', { type: 'button', onClick: () => panelState.setOpen(false), style: { cursor: 'pointer', background: 'none', border: 'none', color: 'inherit' } }, '×'),
    ),
    row('启用翻译', toggle(form.enabled !== false, (value) => save({ enabled: value }))),
    row('显示英文原文', toggle(form.showOriginal !== false, (value) => save({ showOriginal: value }))),
    row('默认展开原文', toggle(form.defaultOpenOriginal === true, (value) => save({ defaultOpenOriginal: value }))),
    row(
      '翻译引擎',
      React.createElement(
        'select',
        { value: form.engine, onChange: (event) => save({ engine: event.target.value }), style: { background: 'inherit', color: 'inherit' } },
        React.createElement('option', { value: 'dsh' }, 'DSH 已配置模型'),
        React.createElement('option', { value: 'ollama' }, 'Ollama 本地'),
        React.createElement('option', { value: 'openai-compatible' }, 'OpenAI 兼容'),
      ),
    ),
    form.engine === 'ollama'
      ? row(
          'Ollama 模型',
          React.createElement(
            'span',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
            React.createElement('input', {
              list: 'dsh-think-zh-models',
              defaultValue: form.engines?.ollama?.model ?? '',
              placeholder: '输入以筛选',
              onBlur: (event) => save({ engines: { ...form.engines, ollama: { ...form.engines?.ollama, model: event.target.value } } }),
              style: { width: '140px', background: 'inherit', color: 'inherit' },
            }),
            React.createElement(
              'datalist',
              { id: 'dsh-think-zh-models' },
              models.map((name) => React.createElement('option', { key: name, value: name })),
            ),
            React.createElement('span', { style: { opacity: 0.6, fontSize: '11px' } }, `${models.length} 个`),
          ),
        )
      : null,
    React.createElement('div', { style: { marginTop: '8px', opacity: 0.75, lineHeight: 1.5 } }, status === '' ? '设置即时保存；翻译只作用于显示层，会话记录不变。' : status),
    React.createElement(
      'button',
      {
        type: 'button',
        onClick: () => {
          setStatus('探活中…');
          void post('/probe', {})
            .then((payload) => setStatus(payload?.ok ? `引擎可用 · ${payload.ms}ms · ${String(payload.sample ?? '').slice(0, 40)}` : `探活失败：${payload?.error ?? ''}`))
            .catch((error) => setStatus(String(error?.message ?? error)));
        },
        style: { marginTop: '8px', cursor: 'pointer', background: 'none', color: 'inherit', border: '1px solid currentColor', borderRadius: '6px', padding: '3px 8px' },
      },
      '测试引擎连通性',
    ),
  );
}
