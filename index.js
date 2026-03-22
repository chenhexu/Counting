/**
 * Counter: default alternating account1 → odd, account2 → even; or SELF_COUNT_USER=DISCORD_TOKEN_ACCOUNT1|2 for one account.
 * Uses discord.js-selfbot-v13 (user accounts). This violates Discord ToS; accounts may be banned.
 */

const { Client } = require('discord.js-selfbot-v13');
require('dotenv').config();

const TOKEN1 = process.env.DISCORD_TOKEN_ACCOUNT1;
const TOKEN2 = process.env.DISCORD_TOKEN_ACCOUNT2;

const VERBOSE =
  process.env.LOG_VERBOSE === '1' ||
  process.env.LOG_VERBOSE === 'true' ||
  process.env.COUNTERBOT_VERBOSE === '1';

/** Per-send wait before posting: random between min and max ms (default 800–1300). Set SEND_DELAY_MS for a fixed delay instead. */
const SEND_DELAY_MS_LEGACY =
  process.env.SEND_DELAY_MS != null && String(process.env.SEND_DELAY_MS).trim() !== ''
    ? Math.max(0, parseInt(process.env.SEND_DELAY_MS, 10) || 0)
    : null;
const SEND_DELAY_MIN_MS = Math.max(0, parseInt(process.env.SEND_DELAY_MIN_MS ?? '800', 10) || 800);
const SEND_DELAY_MAX_MS = Math.max(0, parseInt(process.env.SEND_DELAY_MAX_MS ?? '1300', 10) || 1300);

/** After a successful number send, sometimes wait longer so humans can resync (default 4.5–6s, ~8% chance). */
const RHYTHM_BREAK_MIN_MS = Math.max(0, parseInt(process.env.RHYTHM_BREAK_MIN_MS ?? '4500', 10) || 4500);
const RHYTHM_BREAK_MAX_MS = Math.max(0, parseInt(process.env.RHYTHM_BREAK_MAX_MS ?? '6000', 10) || 6000);
const RHYTHM_BREAK_CHANCE = (() => {
  const v = parseFloat(process.env.RHYTHM_BREAK_CHANCE ?? '0.08');
  if (Number.isNaN(v)) return 0.08;
  return Math.min(1, Math.max(0, v));
})();

/** After non-number human chat: clear slow mode (default 10s). */
const HUMAN_SLOW_IDLE_MS = Math.max(1000, parseInt(process.env.HUMAN_SLOW_IDLE_MS ?? '10000', 10) || 10000);
/** After a human sends a number: clear full stop (default 60s). */
const HUMAN_NUMBER_IDLE_MS = Math.max(1000, parseInt(process.env.HUMAN_NUMBER_IDLE_MS ?? '60000', 10) || 60000);
/**
 * Full stop runs in phases of this length (default 20s). The first ticks before
 * HUMAN_NUMBER_IDLE_MS only watch for human numbers (handled immediately on message).
 * At each tick at/after the minimum, we check the *previous* phase for non-number human
 * chat; if any, we wait one more phase and check again.
 */
const FULL_STOP_PHASE_MS = Math.max(
  5000,
  parseInt(process.env.FULL_STOP_PHASE_MS ?? process.env.FULL_STOP_HEARTBEAT_MS ?? '20000', 10) || 20000
);
/** Multiply pre-send delay while slow mode is on (human chatted — not a bare number). Default 2.5× longer waits before send. */
const SLOW_MODE_MULT = Math.max(1, parseFloat(process.env.SLOW_MODE_MULT ?? '2.5') || 2.5);

/** After sync: only *test1 / *test2 may be sent; then wait before resuming counting at lastValid. */
const WARMUP_TEST_ONLY_MS = Math.max(0, parseInt(process.env.WARMUP_TEST_ONLY_MS ?? '0', 10) || 0);
const WARMUP_AFTER_PAUSE_MS = Math.max(0, parseInt(process.env.WARMUP_AFTER_PAUSE_MS ?? '2000', 10) || 0);
/** After *test1, send “Next number: n” then wait this long (default 3s) so you can Ctrl+C before *test2 / counting. */
const WARMUP_NEXT_NUMBER_GRACE_MS = Math.max(
  0,
  parseInt(process.env.WARMUP_NEXT_NUMBER_GRACE_MS ?? '3000', 10) || 3000
);

/** Counting bot ignores *-prefixed lines — must stay literal. */
const WARMUP_MSG_1 = '*test1';
const WARMUP_MSG_2 = '*test2';

/** Only replay the newest N messages on startup (Discord allows max 100 per request). Default 10. */
const SYNC_HISTORY_LIMIT = Math.min(
  100,
  Math.max(1, parseInt(process.env.SYNC_HISTORY_LIMIT ?? '10', 10) || 10)
);

/**
 * Snowflake of Counting (e.g. Counting#1881). Strongly recommended — we only trust reactions **added by** this user.
 * If unset, we accept only tag `Counting#1881` (not "counting" in random usernames).
 */
const COUNTING_BOT_USER_ID = process.env.COUNTING_BOT_USER_ID?.trim() || '';

function parseEnvBool(raw, defaultValue = false) {
  if (raw == null || String(raw).trim() === '') return defaultValue;
  const s = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return defaultValue;
}

/**
 * Match Counting’s “self count” channel mode: the same user may post two counts in a row.
 * When false (default), startup sync assumes alternating authors like normal Counting.
 * Env: True / False (or 1/0, yes/no, on/off).
 */
const SELF_COUNT_MODE = parseEnvBool(process.env.SELF_COUNT_MODE, false);

/**
 * Discord user snowflakes (comma or space separated) that may count/chat without slow/full stop.
 * You may also use the literals DISCORD_TOKEN_ACCOUNT1 or DISCORD_TOKEN_ACCOUNT2 to exempt
 * whichever user those tokens belong to (resolved after login).
 */
const SELF_COUNT_USER_IDS = new Set();
let selfCountExemptByAccount1 = false;
let selfCountExemptByAccount2 = false;

for (const part of String(process.env.SELF_COUNT_USER_IDS ?? '')
  .split(/[,\s]+/)
  .map((s) => s.trim())
  .filter(Boolean)) {
  const lower = part.toLowerCase();
  if (lower === 'discord_token_account1' || lower === 'account1') {
    selfCountExemptByAccount1 = true;
  } else if (lower === 'discord_token_account2' || lower === 'account2') {
    selfCountExemptByAccount2 = true;
  } else if (/^\d{17,20}$/.test(part)) {
    SELF_COUNT_USER_IDS.add(part);
  }
}

/**
 * Parsed value of SELF_COUNT_USER. Only applied when SELF_COUNT_MODE=True (otherwise ignored).
 * DISCORD_TOKEN_ACCOUNT1 | … | both → single-account (0 = alternate). Falls back to COUNTING_ACCOUNT_ONLY / COUNTING_CLIENT.
 */
function tryParseSelfCountUserString(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const s = String(raw).trim().toLowerCase();
  if (['both', 'alternate', 'two', '0', 'none', 'off'].includes(s)) return 0;
  if (['discord_token_account1', 'account1', '1', 'one', 'first'].includes(s)) return 1;
  if (['discord_token_account2', 'account2', '2', 'second'].includes(s)) return 2;
  return null;
}

function parseSelfCountUserToAccountOnly() {
  if (!SELF_COUNT_MODE) return null;
  return tryParseSelfCountUserString(process.env.SELF_COUNT_USER);
}

function parseCountingAccountOnly() {
  const fromUser = parseSelfCountUserToAccountOnly();
  if (fromUser !== null) return fromUser;
  const raw = process.env.COUNTING_ACCOUNT_ONLY ?? process.env.COUNTING_CLIENT ?? '';
  const s = String(raw).trim().toLowerCase();
  if (s === '' || s === '0' || s === 'both' || s === 'alternate' || s === 'two') return 0;
  if (s === '1' || s === 'account1' || s === 'first' || s === 'one') return 1;
  if (s === '2' || s === 'account2' || s === 'second') return 2;
  const n = parseInt(raw, 10);
  if (n === 1 || n === 2) return n;
  return 0;
}
const COUNTING_ACCOUNT_ONLY = parseCountingAccountOnly();

/** Accepts raw snowflake or a discord.com/channels/... (or discordapp.com) link; API needs the ID only. */
function normalizeChannelId(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return s;
  const m = s.match(/(?:discord\.com|discordapp\.com)\/channels\/[^/]+\/(\d+)/i);
  if (m) return m[1];
  const loose = s.match(/channels\/[^/]+\/(\d+)/i);
  return loose ? loose[1] : s;
}

const CHANNEL_ID = normalizeChannelId(process.env.CHANNEL_ID);

const needToken1 = COUNTING_ACCOUNT_ONLY !== 2;
const needToken2 = COUNTING_ACCOUNT_ONLY !== 1;
if ((needToken1 && !TOKEN1) || (needToken2 && !TOKEN2) || !CHANNEL_ID) {
  const missingVars = [];
  if (needToken1 && !TOKEN1) missingVars.push('DISCORD_TOKEN_ACCOUNT1');
  if (needToken2 && !TOKEN2) missingVars.push('DISCORD_TOKEN_ACCOUNT2');
  if (!CHANNEL_ID) missingVars.push('CHANNEL_ID');
  console.error('Set', missingVars.join(', '), 'in .env');
  process.exit(1);
}

if (!/^\d+$/.test(CHANNEL_ID)) {
  console.error(
    'CHANNEL_ID must be a numeric channel ID or a link like https://discord.com/channels/<server>/<channel>'
  );
  process.exit(1);
}

const client1 = new Client({ checkUpdate: false });
const client2 = new Client({ checkUpdate: false });

function isSelfCountExemptUser(id) {
  if (!id) return false;
  if (SELF_COUNT_USER_IDS.has(id)) return true;
  if (selfCountExemptByAccount1 && client1.user?.id === id) return true;
  if (selfCountExemptByAccount2 && client2.user?.id === id) return true;
  return false;
}

let lastValid = 0;
/** Each client's REST API sends as that user — must use the matching channel for odd/even. */
let channel1;
let channel2;
let posting = false;
/** If a message tried to trigger send while await ch.send() was in flight, run again after. */
let deferredTryPost = false;
/** Until true, numeric counting sends are blocked (startup warmup). */
let countingAllowed = false;
/** tryPostNext was requested during warmup — run once counting is allowed. */
let pendingPostAfterWarmup = false;
/** Another human sent a count-like message — block sends until idle. */
let fullStopOtherHuman = false;
/** Another human chatted — slow down until idle. */
let slowModeOtherHuman = false;
let idleSlowTimer = null;
/** Fires at each full-stop phase boundary (see FULL_STOP_PHASE_MS). */
let idleNumberTimer = null;
/** When the current full stop began (human number). */
let fullStopStartedAt = 0;
/** How many phase boundaries have fired since fullStopStartedAt (1 = first 20s mark). */
let fullStopPhaseK = 0;
/** Last time another human sent non-number content during full stop (for checkpoint windows). */
let lastOtherHumanNonNumberChatAt = 0;

const handledReactionKeys = new Set();
/** One good-reaction handling per message (Counting may add both 🏆 and ✅). */
const goodReactionHandledMessageIds = new Set();
/** 💾 save on a message — that number did not count; ignore later ✅ on same message. */
const saveHandledMessageIds = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInRangeMs(lo, hi) {
  const a = Math.min(lo, hi);
  const b = Math.max(lo, hi);
  if (b <= 0) return 0;
  return a + Math.floor(Math.random() * (b - a + 1));
}

/** Delay before each send (warmup + counting). Uses SEND_DELAY_MS env if set, else random min–max. */
function delayBeforeSendMs() {
  let d;
  if (SEND_DELAY_MS_LEGACY !== null) d = SEND_DELAY_MS_LEGACY;
  else d = randomInRangeMs(SEND_DELAY_MIN_MS, SEND_DELAY_MAX_MS);
  if (slowModeOtherHuman && d > 0 && SLOW_MODE_MULT > 1) d = Math.max(1, Math.round(d * SLOW_MODE_MULT));
  return d;
}

function maybeRhythmBreakMs() {
  if (RHYTHM_BREAK_CHANCE <= 0 || RHYTHM_BREAK_MAX_MS <= 0) return 0;
  if (Math.random() >= RHYTHM_BREAK_CHANCE) return 0;
  return randomInRangeMs(RHYTHM_BREAK_MIN_MS, RHYTHM_BREAK_MAX_MS);
}

function ts() {
  return new Date().toTimeString().slice(0, 8);
}

function L(...args) {
  console.log(`[counter ${ts()}]`, ...args);
}

function V(...args) {
  if (VERBOSE) L(...args);
}

function previewContent(content) {
  const s = JSON.stringify(content ?? '');
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

function parseCount(content) {
  const s = String(content).trim();
  if (!/^\d+$/.test(s)) return NaN;
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? n : NaN;
}

function authorAllowed(id) {
  return id === client1.user?.id || id === client2.user?.id;
}

function isOurAccount(id) {
  if (!id) return false;
  return id === client1.user?.id || id === client2.user?.id;
}

/** Plain digits only, no spaces — Counting treats this as a count attempt. */
function isPlainDigitOnly(content) {
  return /^\d+$/.test(String(content ?? '').trim());
}

const NUMBER_WORDS = new Set([
  'a',
  'an',
  'and',
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
  'hundred',
  'thousand',
  'million',
  'billion',
]);

/** Whole message is only English number words (e.g. "five", "twenty one", "one hundred"). */
function isSpelledNumberMessage(content) {
  const s = String(content ?? '').trim().toLowerCase();
  if (!s) return false;
  const normalized = s.replace(/[^a-z\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  const tokens = normalized.split(/[\s-]+/).filter(Boolean);
  if (!tokens.length) return false;
  for (const raw of tokens) {
    const t = raw.replace(/-/g, '');
    if (!NUMBER_WORDS.has(t)) return false;
  }
  return true;
}

function formatMsLabel(ms) {
  const s = Math.round(ms / 1000);
  if (s >= 60 && s % 60 === 0) return `${s / 60} min`;
  return `${s}s`;
}

function clearFullStopPhaseTimer() {
  if (idleNumberTimer) {
    clearTimeout(idleNumberTimer);
    idleNumberTimer = null;
  }
}

function scheduleFullStopPhaseTick() {
  if (!fullStopOtherHuman) return;
  if (idleNumberTimer) clearTimeout(idleNumberTimer);
  const nextK = fullStopPhaseK + 1;
  const at = fullStopStartedAt + nextK * FULL_STOP_PHASE_MS;
  const wait = at - Date.now();
  idleNumberTimer = setTimeout(onFullStopPhaseBoundary, Math.max(0, wait));
}

function onFullStopPhaseBoundary() {
  idleNumberTimer = null;
  if (!fullStopOtherHuman) return;
  fullStopPhaseK += 1;
  const T = fullStopStartedAt + fullStopPhaseK * FULL_STOP_PHASE_MS;
  const elapsed = fullStopPhaseK * FULL_STOP_PHASE_MS;

  if (elapsed < HUMAN_NUMBER_IDLE_MS) {
    L(
      `Full stop tick ${fullStopPhaseK} — ${formatMsLabel(elapsed)} of min ${formatMsLabel(HUMAN_NUMBER_IDLE_MS)} (lastValid=${lastValid}): number-streak watch only; human chat is logged for checks after the minimum`
    );
    scheduleFullStopPhaseTick();
    return;
  }

  const windowStart = T - FULL_STOP_PHASE_MS;
  const hadChat =
    lastOtherHumanNonNumberChatAt > windowStart && lastOtherHumanNonNumberChatAt <= T;
  if (hadChat) {
    L(
      `Full stop checkpoint — human chat in last ${formatMsLabel(FULL_STOP_PHASE_MS)} (lastValid=${lastValid}): extending one ${formatMsLabel(FULL_STOP_PHASE_MS)} phase; next check at end of that window`
    );
    scheduleFullStopPhaseTick();
    return;
  }

  fullStopOtherHuman = false;
  slowModeOtherHuman = false;
  fullStopStartedAt = 0;
  fullStopPhaseK = 0;
  lastOtherHumanNonNumberChatAt = 0;
  L(`Human silence satisfied — full stop lifted, counting resumes (lastValid=${lastValid})`);
  void tryPostNext('human number idle');
}

function beginFullStopPhaseSchedule() {
  fullStopStartedAt = Date.now();
  fullStopPhaseK = 0;
  lastOtherHumanNonNumberChatAt = 0;
  scheduleFullStopPhaseTick();
}

function scheduleSlowIdleClear() {
  if (idleSlowTimer) clearTimeout(idleSlowTimer);
  idleSlowTimer = setTimeout(() => {
    idleSlowTimer = null;
    if (fullStopOtherHuman) return;
    slowModeOtherHuman = false;
    L(`No human activity for ${formatMsLabel(HUMAN_SLOW_IDLE_MS)} — slow mode off (normal pacing)`);
  }, HUMAN_SLOW_IDLE_MS);
}

/** Non-bot, not account1/2 — typing in the counter channel (excludes self-count exempt IDs). */
function isOtherHuman(msg) {
  if (msg.channelId !== CHANNEL_ID) return false;
  if (msg.author?.bot) return false;
  if (isOurAccount(msg.author?.id)) return false;
  if (isSelfCountExemptUser(msg.author?.id)) return false;
  return true;
}

function onOtherHumanMessage(msg) {
  const c = msg.content ?? '';
  const tag = msg.author?.tag ?? msg.author?.id ?? '?';
  const digit = isPlainDigitOnly(c);
  const word = isSpelledNumberMessage(c);

  scheduleSlowIdleClear();

  if (digit || word) {
    fullStopOtherHuman = true;
    slowModeOtherHuman = true;
    clearFullStopPhaseTimer();
    L(
      `Human entered a number (${tag}) — stopping immediately. Min ${formatMsLabel(HUMAN_NUMBER_IDLE_MS)} quiet, then a ${formatMsLabel(FULL_STOP_PHASE_MS)} checkpoint every ${formatMsLabel(FULL_STOP_PHASE_MS)} (chat in the prior window extends one phase).`
    );
    beginFullStopPhaseSchedule();
  } else {
    slowModeOtherHuman = true;
    if (!fullStopOtherHuman) {
      L(
        `Human activity detected (${tag}) — slowing down: pre-send waits are ${SLOW_MODE_MULT}× longer. Back to normal after ${formatMsLabel(HUMAN_SLOW_IDLE_MS)} with no human messages.`
      );
    } else {
      lastOtherHumanNonNumberChatAt = Date.now();
      V(`full stop: recorded human chat (${tag}) for next ${formatMsLabel(FULL_STOP_PHASE_MS)} checkpoint (no immediate extend log)`);
    }
  }
}

/** Plain text + embed body (Counting bot faults are usually in embeds). */
function collectMessageText(msg) {
  const parts = [];
  if (msg.content) parts.push(String(msg.content));
  for (const e of msg.embeds ?? []) {
    if (e.title) parts.push(String(e.title));
    if (e.description) parts.push(String(e.description));
    if (e.footer?.text) parts.push(String(e.footer.text));
    if (e.author?.name) parts.push(String(e.author.name));
    for (const f of e.fields ?? []) {
      if (f.name) parts.push(String(f.name));
      if (f.value) parts.push(String(f.value));
    }
  }
  return parts.join('\n');
}

/**
 * messageReactionAdd(reaction, user) — `user` is whoever **added** the reaction.
 * We ignore reactions from everyone except the Counting application user.
 */
function isCountingBotUser(user) {
  if (!user?.bot) return false;
  if (COUNTING_BOT_USER_ID) return user.id === COUNTING_BOT_USER_ID;
  return String(user.tag || '').toLowerCase() === 'counting#1881';
}

function reactionIsCross(emoji) {
  if (!emoji) return false;
  const n = String(emoji.name || '');
  const lower = n.toLowerCase();
  if (lower === 'x') return true;
  if (n === '❌' || n === '\u274c') return true;
  if (lower === 'cross_mark' || lower === 'heavy_multiplication_x') return true;
  return false;
}

/** Accepted count — advance lastValid (🏆 ✅ 💯 on 100). */
function reactionIsGoodCount(emoji) {
  if (!emoji) return false;
  const n = String(emoji.name || '');
  const lower = n.toLowerCase();
  if (n === '🏆' || lower === 'trophy') return true;
  if (n === '✅' || lower === 'white_check_mark' || n === '\u2705') return true;
  if (n === '💯' || lower === '100' || lower === 'hundred_points') return true;
  return false;
}

/** 💾 = save used — wrong number forgiven; must not count as a successful step. */
function reactionIsSave(emoji) {
  if (!emoji) return false;
  const n = String(emoji.name || '');
  const lower = n.toLowerCase();
  if (n === '💾' || lower === 'floppy_disk') return true;
  return false;
}

/** 🚧 = number did not register — treat as still at n−1 and resend n. */
function reactionIsConstruction(emoji) {
  if (!emoji) return false;
  const n = String(emoji.name || '');
  const lower = n.toLowerCase();
  return n === '🚧' || lower === 'construction';
}

/** ⚠️ = warning (e.g. duplicate) but streak continues — no redo, no restart. */
function reactionIsWarningOnly(emoji) {
  if (!emoji) return false;
  const n = String(emoji.name || '');
  const lower = n.toLowerCase();
  return n === '⚠️' || lower === 'warning' || n === '\u26a0\ufe0f' || n === '\u26a0';
}

/**
 * Counting bot embeds that mean the run reset to 1. NOT "Same number counted twice" (warning only).
 */
function isCountingFaultResetMessage(msg) {
  if (!msg.author?.bot) return false;
  const text = collectMessageText(msg);
  if (!text.trim()) return false;
  const t = text.toLowerCase();
  if (t.includes('same number counted twice')) return false;
  const restart =
    t.includes('start at 1') || t.includes('restart at 1') || t.includes('begin at 1') || t.includes('back to 1');
  if (!restart) return false;
  if (t.includes('go back') || t.includes("can't go back") || t.includes('cant go back')) return true;
  if ((t.includes('skipped') && t.includes('number')) || t.includes('skipped a number')) return true;
  if (t.includes('two or more numbers') || t.includes('sent two or more')) return true;
  return false;
}

async function onCountingReaction(reaction, user) {
  let u = user;
  if (u?.partial) {
    try {
      u = await u.fetch();
    } catch {
      return;
    }
  }
  if (!isCountingBotUser(u)) return;
  if (reaction.message.channelId !== CHANNEL_ID) return;

  const key = `${reaction.message.id}:${reaction.emoji?.id || reaction.emoji?.name}:${u.id}`;
  if (handledReactionKeys.has(key)) return;
  handledReactionKeys.add(key);
  if (handledReactionKeys.size > 5000) handledReactionKeys.clear();

  try {
    if (reaction.partial) await reaction.fetch();
  } catch {
    return;
  }
  let msg = reaction.message;
  try {
    if (msg.partial) msg = await msg.fetch();
  } catch {
    return;
  }
  if (msg.channelId !== CHANNEL_ID) return;

  const emoji = reaction.emoji;
  if (reactionIsCross(emoji)) {
    lastValid = 0;
    L('Counting ❌ (reactor=Counting) → lastValid=0', 'msg=', msg.id);
    void tryPostNext('counting x');
    return;
  }
  if (reactionIsSave(emoji)) {
    saveHandledMessageIds.add(msg.id);
    if (saveHandledMessageIds.size > 2000) saveHandledMessageIds.clear();
    goodReactionHandledMessageIds.delete(msg.id);
    L('Counting 💾 save — number not registered', 'msg=', msg.id, previewContent(msg.content));
    return;
  }
  if (reactionIsConstruction(emoji)) {
    const c = String(msg.content ?? '').trim();
    if (!isPlainDigitOnly(c)) {
      L('Counting 🚧 on non-integer message — no redo', previewContent(c), 'msg=', msg.id);
      return;
    }
    const n = parseCount(c);
    if (Number.isNaN(n) || n < 1) {
      V('Counting 🚧 but no parseable number', 'msg=', msg.id);
      return;
    }
    lastValid = n - 1;
    goodReactionHandledMessageIds.delete(msg.id);
    L('Counting 🚧 not registered → redo', n, 'lastValid=', lastValid);
    void tryPostNext('construction');
    return;
  }
  if (reactionIsWarningOnly(emoji)) {
    V('Counting ⚠️ warning only', 'msg=', msg.id);
    return;
  }
  if (reactionIsGoodCount(emoji)) {
    if (saveHandledMessageIds.has(msg.id)) {
      V('skip OK reaction — message has 💾 save', msg.id);
      return;
    }
    const n = parseCount(msg.content);
    if (Number.isNaN(n)) return;
    if (goodReactionHandledMessageIds.has(msg.id)) {
      V('skip duplicate OK reaction same msg', msg.id);
      return;
    }
    goodReactionHandledMessageIds.add(msg.id);
    if (goodReactionHandledMessageIds.size > 2000) goodReactionHandledMessageIds.clear();

    lastValid = n;
    L('Counting OK reaction → lastValid=', n, 'emoji=', emoji.name, 'msg=', msg.id);
    // Always queue next: optimistic send already set lastValid, so we must not require "value changed" or acc1 never gets 5.
    void tryPostNext('trophy');
  }
}

/**
 * @returns {{ changed: boolean, reason: string }}
 */
function applyMessage(msg, context = 'live') {
  const before = lastValid;
  const tag = msg.author?.tag ?? msg.author?.id ?? '?';

  if (msg.channelId !== CHANNEL_ID) {
    V(`${context} skip wrong channel`, msg.channelId);
    return { changed: false, reason: 'wrong_channel' };
  }

  if (msg.author?.bot) {
    if (isCountingFaultResetMessage(msg)) {
      lastValid = 0;
      L(`${context} Counting fault → lastValid=0 (restart at 1)  [${tag}]`);
      return { changed: true, reason: 'counting_fault' };
    }
    V(`${context} ignore bot`, tag);
    return { changed: false, reason: 'ignore_bot' };
  }

  if (!authorAllowed(msg.author.id)) {
    V(`${context} other human (state from Counting 🏆/❌)`, tag);
    return { changed: false, reason: 'foreign_chat' };
  }

  const n = parseCount(msg.content);
  if (Number.isNaN(n)) {
    V(`${context} skip not a plain number`, tag, previewContent(msg.content));
    return { changed: false, reason: 'not_plain_integer' };
  }

  V(`${context} bare count from us — lastValid from Counting 🏆/❌ (not message rules)`, tag, n);
  return { changed: false, reason: 'count_via_reactions' };
}

/**
 * Only the newest N messages are loaded — the chain rarely starts at 1 in this window.
 * Find the last valid consecutive suffix (e.g. …58→67) instead of replaying from 1.
 */
function sliceAfterLastFault(sorted) {
  let lastFault = -1;
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].channelId !== CHANNEL_ID) continue;
    if (sorted[i].author?.bot && isCountingFaultResetMessage(sorted[i])) lastFault = i;
  }
  return lastFault >= 0 ? sorted.slice(lastFault + 1) : sorted;
}

/**
 * Only include human number messages where Counting reacted with ✅/🏆/💯 — not 💾 (save).
 */
async function classifyCountingReactionOnNumberMessage(msg) {
  try {
    let m = msg;
    if (m.partial) {
      try {
        m = await m.fetch();
      } catch {
        return 'none';
      }
    }
    if (!m.reactions?.cache?.size) return 'none';

    let hasSave = false;
    let hasGood = false;
    for (const reaction of m.reactions.cache.values()) {
      try {
        if (reaction.partial) await reaction.fetch();
      } catch {
        continue;
      }
      const emoji = reaction.emoji;
      if (!reactionIsSave(emoji) && !reactionIsGoodCount(emoji)) continue;
      let countingReacted = false;
      try {
        const users = await reaction.users.fetch();
        countingReacted = [...users.values()].some((u) => isCountingBotUser(u));
      } catch {
        continue;
      }
      if (!countingReacted) continue;
      if (reactionIsSave(emoji)) hasSave = true;
      if (reactionIsGoodCount(emoji)) hasGood = true;
    }
    if (hasSave) return 'save';
    return hasGood ? 'good' : 'none';
  } catch {
    return 'none';
  }
}

async function buildCountEventsFromMessages(messages) {
  const events = [];
  for (const msg of messages) {
    if (msg.channelId !== CHANNEL_ID) continue;
    if (msg.author?.bot) continue;
    const n = parseCount(msg.content);
    if (Number.isNaN(n)) continue;
    const kind = await classifyCountingReactionOnNumberMessage(msg);
    if (kind === 'save') {
      V('sync: skip number msg — Counting 💾 (save)', msg.id, n);
      continue;
    }
    if (kind !== 'good') {
      V('sync: skip number msg — no Counting ✅/🏆/💯', msg.id, n);
      continue;
    }
    events.push({ n, authorId: msg.author.id });
  }
  return events;
}

/** Match Counting: +1 each step; alternating authors unless SELF_COUNT_MODE (self count). */
function deriveLastValidFromSuffix(events) {
  if (!events.length) return 0;
  for (let start = 0; start < events.length; start++) {
    let ok = true;
    for (let k = start; k < events.length; k++) {
      if (k > start) {
        if (events[k].n !== events[k - 1].n + 1) {
          ok = false;
          break;
        }
        if (!SELF_COUNT_MODE && events[k - 1].authorId === events[k].authorId) {
          ok = false;
          break;
        }
      }
    }
    if (ok) return events[events.length - 1].n;
  }
  return 0;
}

/** Message author is the Counting application bot (same rules as reaction reactor). */
function isCountingApplicationBotAuthor(msg) {
  if (!msg.author?.bot) return false;
  if (COUNTING_BOT_USER_ID) return msg.author.id === COUNTING_BOT_USER_ID;
  return String(msg.author.tag || '').toLowerCase() === 'counting#1881';
}

/** "Save Used" embed: "The next number is: 69 …" — returns that next number, or null. */
function parseSaveUsedNextNumberFromText(text) {
  if (!text) return null;
  const t = String(text).replace(/\*/g, '');
  const m = t.match(/next number is:\s*(\d+)/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

function parseSaveUsedNextNumberFromCountingMessage(msg) {
  if (!isCountingApplicationBotAuthor(msg)) return null;
  for (const e of msg.embeds ?? []) {
    const title = String(e.title || '').trim().toLowerCase();
    if (!title.includes('save used')) continue;
    const parts = [];
    if (e.description) parts.push(e.description);
    if (e.footer?.text) parts.push(e.footer.text);
    for (const f of e.fields ?? []) {
      if (f.name) parts.push(f.name);
      if (f.value) parts.push(f.value);
    }
    const n = parseSaveUsedNextNumberFromText(parts.join('\n'));
    if (n != null) return n;
  }
  return null;
}

/** Newest Save Used embed in the slice (messages sorted oldest → newest). */
function deriveLatestSaveCheckpointNext(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const n = parseSaveUsedNextNumberFromCountingMessage(messages[i]);
    if (n != null) return n;
  }
  return null;
}

async function syncHistory(ch) {
  const batch = await ch.messages.fetch({ limit: SYNC_HISTORY_LIMIT });
  const sorted = Array.from(batch.values()).sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const afterFault = sliceAfterLastFault(sorted);
  const events = await buildCountEventsFromMessages(afterFault);
  const suffixLv = deriveLastValidFromSuffix(events);
  let finalLv = suffixLv;
  const saveNext = deriveLatestSaveCheckpointNext(afterFault);
  if (saveNext != null) {
    const impliedNext = suffixLv + 1;
    if (saveNext !== impliedNext) {
      finalLv = saveNext - 1;
      L(
        `sync: Save Used checkpoint — next number ${saveNext} → lastValid=${finalLv} (suffix implied next ${impliedNext} from lastValid=${suffixLv})`
      );
    } else {
      finalLv = suffixLv;
    }
  }
  lastValid = finalLv;
  L(
    `sync ${sorted.length} msgs (newest), suffix events=${events.length} (✅/🏆/💯 from Counting only; 💾 excluded) → lastValid=${lastValid}`
  );
}

function scheduleFlush() {
  setImmediate(() => {
    void tryPostNext('flush');
  });
}

async function tryPostNext(reason = '') {
  if ((COUNTING_ACCOUNT_ONLY !== 2 && !channel1) || (COUNTING_ACCOUNT_ONLY !== 1 && !channel2)) return;

  if (!countingAllowed) {
    pendingPostAfterWarmup = true;
    V('defer send (warmup)', reason);
    return;
  }

  if (fullStopOtherHuman) {
    V('send deferred (full stop — see heartbeat logs)');
    return;
  }

  if (posting) {
    deferredTryPost = true;
    V('defer send (already posting)', reason);
    return;
  }

  const next = lastValid + 1;
  let ch;
  let who;
  if (COUNTING_ACCOUNT_ONLY === 1) {
    ch = channel1;
    who = client1.user.tag;
  } else if (COUNTING_ACCOUNT_ONLY === 2) {
    ch = channel2;
    who = client2.user.tag;
  } else {
    ch = next % 2 === 1 ? channel1 : channel2;
    who = next % 2 === 1 ? client1.user.tag : client2.user.tag;
  }

  posting = true;
  L(`→ send ${next} as ${who}  [${reason || '—'}]`);
  try {
    const pre = delayBeforeSendMs();
    if (pre > 0) {
      V(`wait ${pre}ms before send`);
      await sleep(pre);
    }
    if (fullStopOtherHuman) {
      L(`  send aborted — a human entered a number during the wait (${who} was about to send ${next})`);
      return;
    }
    const sent = await ch.send(String(next));
    lastValid = next;
    L(`  ok id=${sent.id} (local lastValid=${next}, confirm with Counting 🏆)`);
    const br = maybeRhythmBreakMs();
    if (br > 0) {
      L(`  rhythm break ${br}ms`);
      await sleep(br);
    }
  } catch (e) {
    L(`  FAIL: ${e?.message ?? e}`);
    if (VERBOSE && e?.stack) console.error(e.stack);
  } finally {
    posting = false;
    if (deferredTryPost) {
      deferredTryPost = false;
      scheduleFlush();
    }
  }
}

const handledMessageIds = new Set();

function onIncomingMessage(msg) {
  if (msg.channelId !== CHANNEL_ID) return;
  if (handledMessageIds.has(msg.id)) {
    V('dedupe', msg.id);
    return;
  }
  handledMessageIds.add(msg.id);

  if (isOtherHuman(msg)) onOtherHumanMessage(msg);

  const tag = msg.author?.tag ?? msg.author?.id;
  V('msg', msg.id, tag, previewContent(msg.content), 'lastValid=', lastValid);

  const before = lastValid;
  const result = applyMessage(msg, 'live');
  if (lastValid !== before || result.reason === 'counting_fault') void tryPostNext(result.reason);
}

client1.on('messageCreate', onIncomingMessage);
client2.on('messageCreate', onIncomingMessage);

client1.on('messageReactionAdd', (reaction, user) => {
  void onCountingReaction(reaction, user);
});
client2.on('messageReactionAdd', (reaction, user) => {
  void onCountingReaction(reaction, user);
});

client1.on('ready', () => {
  L('account1 ready:', client1.user.tag);
});

client2.on('ready', () => {
  L('account2 ready:', client2.user.tag);
});

/** *test1, then “Next number: n” + grace so you can Ctrl+C before *test2 / counting. */
async function sendWarmupTest1NextNumberGrace(sendChannel, sendTag) {
  await sendChannel.send(WARMUP_MSG_1);
  L('  warmup sent', WARMUP_MSG_1, 'as', sendTag);
  const next = lastValid + 1;
  const hint = `Next number: ${next}`;
  await sendChannel.send(hint);
  L(
    '  warmup sent',
    hint,
    'as',
    sendTag,
    `— ${WARMUP_NEXT_NUMBER_GRACE_MS}ms grace (Ctrl+C to stop before *test2 / counting)`
  );
  if (WARMUP_NEXT_NUMBER_GRACE_MS > 0) await sleep(WARMUP_NEXT_NUMBER_GRACE_MS);
}

async function runWarmup() {
  countingAllowed = false;
  pendingPostAfterWarmup = false;
  const warmupMsgs =
    COUNTING_ACCOUNT_ONLY !== 0
      ? `${WARMUP_MSG_1} only (single-account)`
      : SELF_COUNT_MODE
        ? `${WARMUP_MSG_1} only (SELF_COUNT_MODE=True — no *test2)`
        : `${WARMUP_MSG_1} / ${WARMUP_MSG_2}`;
  L(
    `warmup: ${warmupMsgs}, then Next number grace ${WARMUP_NEXT_NUMBER_GRACE_MS}ms, then ${WARMUP_TEST_ONLY_MS}ms + ${WARMUP_AFTER_PAUSE_MS}ms, then count from lastValid`
  );
  try {
    const w1 = delayBeforeSendMs();
    if (w1 > 0) await sleep(w1);
    if (COUNTING_ACCOUNT_ONLY === 1) {
      await sendWarmupTest1NextNumberGrace(channel1, client1.user.tag);
    } else if (COUNTING_ACCOUNT_ONLY === 2) {
      await sendWarmupTest1NextNumberGrace(channel2, client2.user.tag);
    } else {
      await sendWarmupTest1NextNumberGrace(channel1, client1.user.tag);
      if (!SELF_COUNT_MODE) {
        const w2 = delayBeforeSendMs();
        if (w2 > 0) await sleep(w2);
        await channel2.send(WARMUP_MSG_2);
        L('  warmup sent', WARMUP_MSG_2, 'as', client2.user.tag);
      } else {
        L('  warmup: skip *test2 — SELF_COUNT_MODE=True');
      }
    }
  } catch (e) {
    L('  warmup test send FAIL:', e?.message ?? e);
  }
  if (WARMUP_TEST_ONLY_MS > 0) {
    L(`  warmup wait ${WARMUP_TEST_ONLY_MS}ms (no counting sends)`);
    await sleep(WARMUP_TEST_ONLY_MS);
  }
  if (WARMUP_AFTER_PAUSE_MS > 0) {
    L(`  warmup pause ${WARMUP_AFTER_PAUSE_MS}ms before counting`);
    await sleep(WARMUP_AFTER_PAUSE_MS);
  }
  countingAllowed = true;
  L('warmup done lastValid=', lastValid, 'counting on');
  if (pendingPostAfterWarmup) {
    pendingPostAfterWarmup = false;
    void tryPostNext('queued during warmup');
  } else {
    void tryPostNext('warmup done');
  }
}

async function start() {
  L('channel', CHANNEL_ID);
  if (COUNTING_ACCOUNT_ONLY !== 2) channel1 = await client1.channels.fetch(CHANNEL_ID);
  if (COUNTING_ACCOUNT_ONLY !== 1) channel2 = await client2.channels.fetch(CHANNEL_ID);
  if (
    (COUNTING_ACCOUNT_ONLY !== 2 && (!channel1 || typeof channel1.send !== 'function')) ||
    (COUNTING_ACCOUNT_ONLY !== 1 && (!channel2 || typeof channel2.send !== 'function'))
  ) {
    console.error('[counter] CHANNEL_ID must be a text channel the active account(s) can access.');
    process.exit(1);
  }
  const activeTag = [
    ...(COUNTING_ACCOUNT_ONLY !== 2 ? [client1.user.tag] : []),
    ...(COUNTING_ACCOUNT_ONLY !== 1 ? [client2.user.tag] : []),
  ].join(' + ');
  L(
    'linked:',
    activeTag,
    SEND_DELAY_MS_LEGACY !== null
      ? `(fixed pre-send ${SEND_DELAY_MS_LEGACY}ms)`
      : `(pre-send jitter ${SEND_DELAY_MIN_MS}–${SEND_DELAY_MAX_MS}ms, rhythm break ${Math.round(RHYTHM_BREAK_CHANCE * 100)}% → ${RHYTHM_BREAK_MIN_MS}–${RHYTHM_BREAK_MAX_MS}ms)`
  );
  L(
    `human rules: slow=${SLOW_MODE_MULT}× pre-send after chat → clear after ${formatMsLabel(HUMAN_SLOW_IDLE_MS)} silence | number → full stop → ${formatMsLabel(FULL_STOP_PHASE_MS)} ticks; before min ${formatMsLabel(HUMAN_NUMBER_IDLE_MS)} only numbers matter; after that each tick checks prior ${formatMsLabel(FULL_STOP_PHASE_MS)} for chat and may extend one phase`
  );
  if (SELF_COUNT_MODE) {
    L('SELF_COUNT_MODE on — startup sync matches Counting self-count (same user may post twice in a row)');
  }
  if (COUNTING_ACCOUNT_ONLY === 1) {
    L(
      'single-account posting: all numbers as',
      client1.user.tag,
      process.env.SELF_COUNT_USER?.trim()
        ? `(SELF_COUNT_USER=${String(process.env.SELF_COUNT_USER).trim()})`
        : '(COUNTING_ACCOUNT_ONLY=1)'
    );
  } else if (COUNTING_ACCOUNT_ONLY === 2) {
    L(
      'single-account posting: all numbers as',
      client2.user.tag,
      process.env.SELF_COUNT_USER?.trim()
        ? `(SELF_COUNT_USER=${String(process.env.SELF_COUNT_USER).trim()})`
        : '(COUNTING_ACCOUNT_ONLY=2)'
    );
  }
  if (COUNTING_ACCOUNT_ONLY !== 0 && !SELF_COUNT_MODE) {
    L('hint: single-account posting needs Counting “self count” — set SELF_COUNT_MODE=True and enable it on the channel');
  }
  {
    const selfUserRaw =
      process.env.SELF_COUNT_USER != null ? String(process.env.SELF_COUNT_USER).trim() : '';
    if (!SELF_COUNT_MODE && selfUserRaw !== '') {
      L(
        'SELF_COUNT_USER ignored (SELF_COUNT_MODE=False) — alternating both accounts unless COUNTING_ACCOUNT_ONLY / COUNTING_CLIENT is set'
      );
    }
    if (SELF_COUNT_MODE && selfUserRaw !== '' && tryParseSelfCountUserString(process.env.SELF_COUNT_USER) === null) {
      L(
        'warning: SELF_COUNT_USER=',
        selfUserRaw,
        'not recognized — use DISCORD_TOKEN_ACCOUNT1, DISCORD_TOKEN_ACCOUNT2, both, or 1/2; falling back to COUNTING_ACCOUNT_ONLY'
      );
    }
  }
  if (SELF_COUNT_USER_IDS.size > 0 || selfCountExemptByAccount1 || selfCountExemptByAccount2) {
    const parts = [];
    if (selfCountExemptByAccount1) parts.push(`DISCORD_TOKEN_ACCOUNT1 → ${client1.user?.id}`);
    if (selfCountExemptByAccount2) parts.push(`DISCORD_TOKEN_ACCOUNT2 → ${client2.user?.id}`);
    for (const id of SELF_COUNT_USER_IDS) parts.push(id);
    L('SELF_COUNT_USER_IDS exempt from slow/full stop:', parts.join(' | '));
  }
  await syncHistory(COUNTING_ACCOUNT_ONLY === 2 ? channel2 : channel1);
  if (!COUNTING_BOT_USER_ID) {
    L('hint: set COUNTING_BOT_USER_ID so only that bot’s reactions update state (fallback: tag Counting#1881 only)');
  }
  await runWarmup();
}

const readyPromises = [];
if (COUNTING_ACCOUNT_ONLY !== 2) readyPromises.push(new Promise((resolve) => client1.once('ready', resolve)));
if (COUNTING_ACCOUNT_ONLY !== 1) readyPromises.push(new Promise((resolve) => client2.once('ready', resolve)));

Promise.all(readyPromises)
  .then(start)
  .catch((e) => {
    console.error('[counter]', e);
    process.exit(1);
  });

if (COUNTING_ACCOUNT_ONLY !== 2 && TOKEN1) client1.login(TOKEN1);
if (COUNTING_ACCOUNT_ONLY !== 1 && TOKEN2) client2.login(TOKEN2);
