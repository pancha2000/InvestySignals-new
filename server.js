// ============================================================
//  InvestySignals — Backend Server (Upgraded v4)
//  Node.js + Express + MongoDB + Firebase Admin + WebSocket
//
//  v4 FIXES (all bugs resolved):
//  [F1]  BOS detection — close-based confirmation (no fake wick BOS)
//  [F2]  Entry zone — direction-aware (LONG=pullback zone, SHORT=push zone)
//  [F3]  currentPrice — live Binance ticker price (not stale 1H close)
//  [F4]  FVG — unmitigated only (filled FVGs excluded)
//  [F5]  RSI Divergence — proper swing pivot comparison (10-candle lookback)
//  [F6]  Score display — netScore (bull-bear) not just bullScore
//  [F7]  SL swing lookback — 8→15 candles for proper structure
//  [F8]  BTC context — 4H structure added alongside 1D EMA
//  [F9]  ATR entry — 15m ATR used for 15m entry zone refinement
//  [F10] TP levels — nearest S/R level aware (avoid placing TP inside SR)
//  [F11] Stochastic RSI added (1H, 15m) for overbought/oversold timing
//  [F12] CVD proxy — volume-weighted direction for entry confirmation
//
//  v3 UPGRADES (from previous version):
//  [1]  Klines cache (5-min TTL)
//  [2]  Binance API retry + exponential backoff
//  [3]  Candle outlier sanitization (median ±15%)
//  [4]  Completed candle fix (forming candle excluded)
//  [5]  calcADX — choppy market detection
//  [6]  Net scoring (bullScore − bearScore)
//  [7]  Weighted direction
//  [8]  findOrderBlock — explosive move + mitigation validated
//  [9]  Structure-aware SL
//  [10] HTF/LTF conflict detection
//  [11] Per-user throttle (30s)
//  [12] News blackout toggle
//  [13] State tracking + trend_flip WS broadcast
//  [14] Signal freshness flags
// ============================================================

'use strict';
require('dotenv').config();

const express    = require('express');
const http       = require('http');
const WebSocket  = require('ws');
const mongoose   = require('mongoose');
const cors       = require('cors');
const helmet     = require('helmet');
const rateLimit  = require('express-rate-limit');
const path       = require('path');
const admin      = require('firebase-admin');

const Signal       = require('./models/Signal');
const User         = require('./models/User');
// PaperTrade model defined inline in paper trade section below
const Settings     = require('./models/Settings');
const Announcement = require('./models/Announcement');
const Report          = require('./models/Report');
const BalanceRequest  = require('./models/BalanceRequest');
const Event           = require('./models/Event');

// ── NEW: Hybrid Autonomous AI Agent (Quant Analyst Copilot) ──
// All LangChain/Groq orchestration lives in ai_agent.js; this file only
// wires HTTP routes to it. market_tools.js (the migrated indicator engine)
// is required *inside* ai_agent.js, not here, so server.js never needs to
// know about LangChain internals.
const aiAgent = require('./ai_agent');
// NEW: reused directly by /api/deep-analysis for the news-risk check below
// (reuses the SAME news engine the AI chat uses — no duplicate news code).
const marketTools = require('./market_tools');
// NEW: Rule-Engine Backtest (Step 1 of the agreed phased plan) — pure
// code, no Groq calls. See backtest_engine.js for the full design notes.
const backtestEngine = require('./backtest_engine');
const BacktestRun = require('./models/BacktestRun');
// NEW: the 24/7 "always watching" historical data collector — separate
// process-internal timer, reads/writes data/market_memory/ on disk, and
// feeds getRecentContext() into /api/deep-analysis's AI prompt.
const marketMemory = require('./market_memory');

// ── Firebase ─────────────────────────────────────────────────
try {
  let credential;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    // Vercel: credentials from environment variable (raw JSON or base64)
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const jsonStr = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf-8');
    credential = admin.credential.cert(JSON.parse(jsonStr));
  } else {
    // VPS / local: credentials from file
    const serviceAccount = require('./serviceAccount.json');
    credential = admin.credential.cert(serviceAccount);
  }
  admin.initializeApp({ credential });
  console.log('✅ Firebase Admin initialized');
} catch (err) {
  console.error('❌ Firebase Admin init failed:', err.message);
  process.exit(1);
}

// ── MongoDB ───────────────────────────────────────────────────
mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/investysignals', {
  maxPoolSize: process.env.VERCEL ? 1 : 10,
  bufferCommands: false,
})
  .then(async () => { console.log('✅ MongoDB connected'); await loadSettingsFromDB(); })
  .catch(err => {
    console.error('❌ MongoDB error:', err.message);
    if (!process.env.VERCEL) process.exit(1);
  });

const ADMIN_EMAILS = ['cdilrukshi52@gmail.com'];

const SETTINGS_DEFAULTS = {
  maintenance: false,
  maintenanceMsg: 'We are making improvements. Please check back shortly.',
  allowRegistrations: true,
  highImpactMode: false,
  highImpactMsg: 'High impact news period — signals temporarily paused.',
  // ── AI providers for /api/deep-analysis: multi-provider, each with an
  // independent ON/OFF toggle (Admin Panel → AI Settings). Tried in
  // priority order — Gemini → Cerebras → Groq — skipping any that are
  // OFF or missing a key; if the first enabled one fails for any reason
  // (rate limit, deprecated model, outage), the next enabled one is
  // tried automatically. Worth knowing for the future: Gemini's own
  // model churn in 2026 has actually been FASTER than Groq's (2.5 → 3 →
  // 3.1 → 3.5 → 3.6 → 3.7 inside months, several with only weeks of
  // preview-stage notice) — no single provider removes the "a model
  // gets killed out from under you" risk, which is exactly why this is
  // multi-provider with automatic failover rather than a hard swap.
  gemini_enabled: true,   // default ON — best free TPM ceiling of the three
  gemini_api_key: '',     // overrides .env GEMINI_API_KEY if set
  // gemini-2.5-flash: GA (stable, not preview), 250K TPM free tier —
  // the most generous free ceiling of any option checked. Known
  // deprecation date: Oct 16, 2026 (Google's own schedule) — re-check
  // ai.google.dev/gemini-api/docs/models before then.
  gemini_model: 'gemini-2.5-flash',
  gemini_max_tokens: 2000,
  gemini_temperature: 0, // 0 = deterministic — same input should give the same signal

  cerebras_enabled: true, // default ON — independent second opinion, own free quota
  // Cerebras serves openai/gpt-oss-120b (OpenAI-compatible API, different
  // request/response shape than Gemini's) with ~30-60K TPM + 1M
  // tokens/day free. Get a free key (no card) at cloud.cerebras.ai.
  cerebras_api_key: '',

  groq_enabled: false,    // default OFF — per explicit request; flip on any time in Admin Panel
  groq_api_key: '',
  groq_model: 'openai/gpt-oss-120b',
  // ── Market Memory (24/7 historical collector) — admin-configurable ──
  marketMemoryEnabled: true,
  marketMemorySymbols: 'BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT', // comma-separated
  marketMemoryIntervalMin: 15,
  marketMemoryRetentionDays: 30,
  marketMemoryCloudSyncEnabled: false,
  marketMemoryCloudRemote: '', // rclone remote name, e.g. 'mega' or 'gdrive'
  // NEW: how long a LIMIT paper-trade order stays PENDING before auto-cancel
  // (see runTPSLCheck's "Infinite Pending" fix).
  limitOrderExpiryHours: 4,
  confluenceThreshold: 5, // admin-configurable version of the const below
  // NEW: Liquidation Cluster tracking (opt-in, separate from the periodic
  // snapshot collector above — this is a continuous WebSocket, different
  // resource profile).
  liquidationTrackingEnabled: false,
};
let globalSettings = { ...SETTINGS_DEFAULTS };

function getMarketMemorySymbolList() {
  return (globalSettings.marketMemorySymbols || SETTINGS_DEFAULTS.marketMemorySymbols)
    .split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
}

// Starts (or restarts, picking up new settings) the collector. Safe to
// call multiple times — market_memory.startCollector() clears any
// previous timer first. NOT started on Vercel: serverless functions have
// no persistent process for a setInterval to live in — this collector
// only makes sense on a real always-on server (VPS).
function applyMarketMemorySettings() {
  if (process.env.VERCEL) return;
  if (!globalSettings.marketMemoryEnabled) { marketMemory.stopCollector(); return; }
  marketMemory.startCollector(getMarketMemorySymbolList, {
    intervalMs: (globalSettings.marketMemoryIntervalMin || 15) * 60 * 1000,
    retentionDays: globalSettings.marketMemoryRetentionDays || 30,
    cloudSync: {
      enabled: !!globalSettings.marketMemoryCloudSyncEnabled,
      remote: globalSettings.marketMemoryCloudRemote,
    },
    liquidationTracking: {
      enabled: !!globalSettings.liquidationTrackingEnabled,
    },
  });
}

async function loadSettingsFromDB() {
  try {
    const docs = await Settings.find({});
    docs.forEach(d => { globalSettings[d.key] = d.value; });
    console.log('⚙️  Settings loaded');
    applyMarketMemorySettings(); // start/restart collector with loaded settings
    CONFLUENCE_THRESHOLD = parseInt(globalSettings.confluenceThreshold) || 5;
  } catch(e) { console.warn('⚠️  Settings load failed:', e.message); }
}
async function saveSettingToDB(key, value) {
  await Settings.findOneAndUpdate({ key }, { value }, { upsert: true, new: true });
}

// ══════════════════════════════════════════════════════════════
// BUG FIX: "AI API key doesn't save" — root cause was that
// `globalSettings` is a plain in-memory JS object, loaded from the DB
// ONCE at process startup (see loadSettingsFromDB() above). If this
// app ever runs under PM2 in CLUSTER mode (more than 1 instance), each
// worker process has its OWN separate copy of `globalSettings` — a key
// saved via the admin panel only updates whichever ONE worker actually
// handled that POST request. Every other worker (including the one
// that might handle the NEXT /api/deep-analysis request, or even the
// next admin-panel page load) kept using its own stale in-memory copy
// until a full restart. From the admin's perspective this looks
// exactly like "I saved it and it didn't save" — the DB write itself
// was actually fine the whole time.
// Fix: the key specifically (the highest-stakes field — a stale model
// name or token limit is harmless, a stale/missing API key breaks
// every analysis) is now re-read from the DB with a short 30s cache
// instead of trusted from the long-lived in-memory object. A save from
// ANY worker becomes visible to ALL workers within 30 seconds, without
// hitting the DB on every single AI call.
let _groqKeyCache = { key: null, ts: 0 };
async function getEffectiveGroqApiKey() {
  const now = Date.now();
  if (_groqKeyCache.key !== null && now - _groqKeyCache.ts < 30_000) return _groqKeyCache.key;
  try {
    const doc = await Settings.findOne({ key: 'groq_api_key' }).lean();
    const dbKey = (doc && doc.value) ? String(doc.value).trim() : '';
    _groqKeyCache = { key: dbKey, ts: now };
    globalSettings.groq_api_key = dbKey; // keep the in-memory copy in sync too, for anything else that still reads it directly
  } catch (_) {
    // DB hiccup — don't fail the request, just fall back to whatever's already cached/in-memory and retry next call
    if (_groqKeyCache.key === null) _groqKeyCache.key = globalSettings.groq_api_key || '';
    _groqKeyCache.ts = now;
  }
  return _groqKeyCache.key;
}

// NEW: same DB-backed short-cache pattern as getEffectiveGroqApiKey()
// above, applied to Gemini from day one — no reason to wait for the
// same PM2 multi-worker staleness bug to bite this key too.
let _geminiKeyCache = { key: null, ts: 0 };
async function getEffectiveGeminiApiKey() {
  const now = Date.now();
  if (_geminiKeyCache.key !== null && now - _geminiKeyCache.ts < 30_000) return _geminiKeyCache.key;
  try {
    const doc = await Settings.findOne({ key: 'gemini_api_key' }).lean();
    const dbKey = (doc && doc.value) ? String(doc.value).trim() : '';
    _geminiKeyCache = { key: dbKey, ts: now };
    globalSettings.gemini_api_key = dbKey;
  } catch (_) {
    if (_geminiKeyCache.key === null) _geminiKeyCache.key = globalSettings.gemini_api_key || '';
    _geminiKeyCache.ts = now;
  }
  return _geminiKeyCache.key;
}

// ── BUG FIX (Aug 2026): Timeout-safe fetch wrapper ───────────────
// Several raw `fetch()` calls to Binance in this file had NO timeout at
// all (unlike market_tools.js's fetchJSON, which times out at 6-10s).
// Node's fetch has no meaningful default timeout, so if Binance ever
// hangs/stalls, these calls could block the request far longer than the
// frontend's own 90s AbortController expects — the browser gives up and
// shows an error, but the server-side request (and its DB/Groq work)
// keeps running, wasting a connection/slot on a small VPS. Every direct
// `fetch()` to Binance below is now routed through this, matching the
// timeout discipline already used everywhere else in the app.
async function fetchWithTimeout(url, { timeoutMs = 8000, ...opts } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

// ── [1][2] Klines Cache + Retry ──────────────────────────────
const klinesCache   = new Map();
const KLINES_TTL    = 5 * 60 * 1000;  // BUG FIX: 5min TTL — 15min was too stale for fast markets

async function fetchKlinesCached(symbol, interval, limit = 200, retries = 3, skipCacheRead = false) {
  const key    = `${symbol}_${interval}_${limit}`;
  const cached = klinesCache.get(key);
  // BUG FIX (Stale Entry Flaw): when skipCacheRead is true, we ignore any
  // cached value and always hit Binance fresh — used for the ENTRY
  // timeframe (M15) in /api/deep-analysis, where a 5-minute-old candle
  // can meaningfully differ from the live market and cause bad entries.
  // Higher timeframes (H1/H4/D1) still use the cache — a 4h/1d candle's
  // shape does not meaningfully change within 5 minutes, and caching them
  // avoids hammering Binance on every analysis request.
  if (!skipCacheRead && cached && Date.now() - cached.ts < KLINES_TTL) return cached.data;

  // Try futures API first, fall back to spot for coins not on futures (e.g. XLM, ALGO)
  const urls = [
    `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`,
    `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`,
  ];

  for (const url of urls) {
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const r = await fetchWithTimeout(url, { timeoutMs: 8000 }); // BUG FIX: was a bare fetch() with no timeout
        if (r.status === 429) { await new Promise(res => setTimeout(res, 1000 * Math.pow(2, attempt))); continue; }
        if (!r.ok) break; // try next URL
        const data = await r.json();
        if (!Array.isArray(data) || data.length < 5) break; // invalid, try spot
        klinesCache.set(key, { data, ts: Date.now() }); // still populate cache — other (non-entry) consumers benefit
        return data;
      } catch(e) {
        if (attempt === retries - 1) break; // try next URL
        await new Promise(res => setTimeout(res, 500 * (attempt + 1)));
      }
    }
  }
  throw new Error(`fetchKlines failed: ${symbol} ${interval} — not found on futures or spot`);
}

// ── Chart pagination fetch (View Chart feature) ───────────────
// Historical CLOSED candles never change once formed, so pages that
// specify an endTime are cached FOREVER (unbounded key growth here is
// fine — a user scrolling back through a coin's whole history only ever
// generates a bounded number of unique (symbol,interval,endTime) pages).
// The "latest" page (no endTime = live edge of the chart) is NOT cached
// long, same reasoning as the live-price cache below.
const chartPageCache = new Map();
async function fetchKlinesRange(symbol, interval, limit = 500, endTime = null) {
  const key = `${symbol}_${interval}_${limit}_${endTime || 'latest'}`;
  const cached = chartPageCache.get(key);
  if (cached && (endTime || Date.now() - cached.ts < 15000)) return cached.data; // historical: forever, latest: 15s

  const endParam = endTime ? `&endTime=${endTime}` : '';
  const urls = [
    `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}${endParam}`,
    `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}${endParam}`,
  ];
  for (const url of urls) {
    try {
      const r = await fetchWithTimeout(url, { timeoutMs: 8000 }); // BUG FIX: was a bare fetch() with no timeout
      if (!r.ok) continue;
      const data = await r.json();
      if (!Array.isArray(data) || data.length === 0) continue;
      chartPageCache.set(key, { data, ts: Date.now() });
      return data;
    } catch (_) { /* try next URL */ }
  }
  throw new Error(`fetchKlinesRange failed: ${symbol} ${interval}`);
}

// ── [F3] Live price cache ────────────────────────────────────
const priceCache = new Map();
const PRICE_TTL  = 10 * 1000; // 10 seconds

async function getLivePrice(symbol) {
  const cached = priceCache.get(symbol);
  if (cached && Date.now() - cached.ts < PRICE_TTL) return cached.price;
  try {
    // Try futures first, fall back to spot for coins not on futures
    let price = null;
    const fr = await fetchWithTimeout(`https://fapi.binance.com/fapi/v1/ticker/price?symbol=${symbol}`, { timeoutMs: 6000 }); // BUG FIX: was a bare fetch() with no timeout
    if (fr.ok) {
      const fd = await fr.json();
      price = parseFloat(fd.price) || null;
    }
    if (!price) {
      const sr = await fetchWithTimeout(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`, { timeoutMs: 6000 }); // BUG FIX: was a bare fetch() with no timeout
      if (sr.ok) {
        const sd = await sr.json();
        price = parseFloat(sd.price) || null;
      }
    }
    if (price) priceCache.set(symbol, { price, ts: Date.now() });
    return price;
  } catch(e) { return null; }
}

// ── Normalize trading pair — always ensure USDT suffix ───────
// XLM → XLMUSDT, BTCUSDT → BTCUSDT, btc → BTCUSDT
function normalizePair(pair) {
  if (!pair) return '';
  const p = pair.toString().toUpperCase().replace(/[^A-Z0-9]/g, '').trim();
  return p.endsWith('USDT') ? p : p + 'USDT';
}

// ── [3] Outlier Sanitization ─────────────────────────────────
function sanitizeCandles(klines) {
  if (!klines || klines.length < 10) return klines;
  // NEW: Whipsaw Protection — drop the currently-forming (not-yet-closed)
  // candle before it ever reaches RSI/MACD/structure/S-R calculations.
  // Binance's /klines always includes the in-progress candle as the last
  // element; using it means indicator values can still change before that
  // candle actually closes, producing false breakout signals that flip
  // back moments later (a classic "whale trap" / whipsaw pattern). Only
  // fully-closed candles are used from here on. closeTime is index [6].
  const last = klines[klines.length - 1];
  const lastCloseTime = last && Number(last[6]);
  const closed = (lastCloseTime && lastCloseTime > Date.now()) ? klines.slice(0, -1) : klines;
  // FIX: the old "drop any candle whose close is >30% from the window MEDIAN" filter deleted
  // VALID candles in every trending market (e.g. a 100->220 daily trend lost 51 of 250 candles,
  // including the newest ones), which corrupted RSI/EMA/ATR/structure and every backtest.
  // Now only structurally invalid rows are dropped.
  return closed.filter(k => {
    const h = parseFloat(k[2]), l = parseFloat(k[3]), c = parseFloat(k[4]);
    return Number.isFinite(h) && Number.isFinite(l) && Number.isFinite(c) && c > 0 && h >= l;
  });
}

// ── [13] State + [11] Throttle ───────────────────────────────
const analysisState    = new Map();
const lastAnalysisTime = new Map();
const ANALYSIS_COOLDOWN = 0; // No cooldown — removed per user request

// ── Thesis Tracking (per user per coin) ──────────────────────
// Key: uid+':'+coin — stores previous analysis for flip detection
const thesisState = new Map();
let CONFLUENCE_THRESHOLD = 5;
// ── Trade-management constants (single source of truth) ──
const ENABLE_DCA_PLAN    = false;   // DCA/averaging-down removed: it widened SL and enlarged losses
const MAX_LEVERAGE       = 10;      // was 125x; SL is often beyond the liquidation price at high leverage
const TP1_CLOSE_FRACTION = 0.3;     // 30% closed at TP1 (was 50%): keeps winners large enough vs the full-size losers
const TAKER_FEE_RATE     = 0.0005;  // 0.05% per side (Binance futures taker) — applied entry+exit to paper PnL // score/10 — below this = NEUTRAL. Now admin-configurable (see SETTINGS_DEFAULTS.confluenceThreshold), this is just the fallback default.

// ── STABILITY UPGRADE: periodic cache/state cleanup ──────────
// klinesCache/priceCache entries were only ever checked for staleness on
// READ (an expired entry just gets ignored, never deleted) — on a
// long-running VPS process this means the Map keeps growing forever with
// every symbol/interval/limit combination ever requested. thesisState has
// the same issue (never expired at all). None of this caused the
// "analysis failed" errors directly, but on a small VPS it's exactly the
// kind of slow leak that eventually causes OOM crashes / restarts, which
// THEN show up as unrelated-looking analysis failures. Sweep every 30 min.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of klinesCache) if (now - entry.ts > KLINES_TTL) klinesCache.delete(key);
  for (const [key, entry] of priceCache)  if (now - entry.ts > PRICE_TTL)  priceCache.delete(key);
  for (const [key, entry] of thesisState) if (now - entry.ts > 6 * 60 * 60 * 1000) thesisState.delete(key);
}, 30 * 60 * 1000).unref();

// ── Express ───────────────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
const allowedOrigin = process.env.ALLOWED_ORIGIN;
// BUG FIX: CORS — www. + non-www + mobile app requests all allowed
const allowedOrigins = allowedOrigin
  ? [
      allowedOrigin,
      allowedOrigin.replace('://www.', '://'),
      allowedOrigin.replace('://', '://www.'),
    ].filter(Boolean)
  : null;
app.use(cors({
  origin: (origin, cb) => {
    // Allow requests with no origin (mobile apps, curl, server-to-server)
    if (!origin) return cb(null, true);
    // If no ALLOWED_ORIGIN set, allow all
    if (!allowedOrigins) return cb(null, true);
    // Check allowed list
    if (allowedOrigins.includes(origin)) return cb(null, true);
    // Allow anyway in development or if origin is undefined
    return cb(null, true); // BUG FIX: was throwing CORS error blocking all requests
  },
  credentials: true
}));
app.use(express.json({ limit: '5mb' }));

const apiLimiter   = rateLimit({ windowMs: 15*60*1000, max: 300, standardHeaders: true, legacyHeaders: false, message: { success: false, error: 'Too many requests.' } });
const adminLimiter = rateLimit({ windowMs: 15*60*1000, max: 1000, standardHeaders: true, legacyHeaders: false, message: { success: false, error: 'Too many requests.' } });
app.use('/api/admin/', adminLimiter);
app.use('/api/', apiLimiter);

const BLOCKED_STATIC = ['.env','serviceAccount.json','package.json','.gitignore','deploy.sh','server.js','node_modules','market_tools.js','ai_agent.js','backtest_engine.js'];

// Block sensitive files before static serving
app.use((req, res, next) => {
  const file = path.basename(req.path);
  if (BLOCKED_STATIC.includes(file)) return res.status(403).json({ success: false, error: 'Forbidden' });
  next();
});
// Serve HTML/CSS/JS files from project root
app.use(express.static(path.join(__dirname)));

// ════════════════════════════════════════════════════════════════════
//  NEW — Hybrid Autonomous AI Agent routes (Trade Copilot + Global Chat)
//  Everything AI-related streams over SSE. Both routes require a logged
//  -in user (verifyToken, defined below — hoisted, safe to use here) so
//  an anonymous bot can never hammer the Groq quota for free. A tighter,
//  dedicated rate limit sits on top of the existing global apiLimiter
//  specifically to protect the (paid, per-token) Groq API from abuse.
// ════════════════════════════════════════════════════════════════════
const aiChatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.AI_CHAT_RATE_LIMIT_MAX || '12', 10), // 12 messages / minute / IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'You are sending messages too quickly — please slow down a little.' },
});

/** Shared resolver so both AI routes always use the SAME Groq credentials
 *  and model the admin already configured for the rest of the app
 *  (Settings → groq_api_key/groq_model), exactly mirroring how
 *  /api/deep-analysis used to resolve its own Groq config before that
 *  route switched to the multi-provider Gemini/Cerebras/Groq chain.
 *  This agent tool still calls Groq directly (its own separate,
 *  tool-calling-capable code path) — groq_temperature was removed from
 *  SETTINGS_DEFAULTS when /api/deep-analysis stopped reading it, so a
 *  fallback default is applied here instead of silently sending
 *  `undefined` as the temperature. */
function resolveAgentConfig() {
  return {
    apiKey: globalSettings.groq_api_key || process.env.GROQ_API_KEY,
    modelName: globalSettings.groq_model,
    temperature: globalSettings.groq_temperature ?? 0.2,
  };
}


// 1) TRADE COPILOT — side-panel chat scoped to one already-generated report
app.post('/api/agent/trade-chat', verifyToken, aiChatLimiter, async (req, res) => {
  const { message, history, reportContext } = req.body || {};
  await aiAgent.handleAgentChat({
    res,
    mode: 'trade_copilot',
    history,
    userMessage: message,
    reportContext,
    ...resolveAgentConfig(),
  });
});

// 2) GLOBAL AI CHAT — the open "Crypto ChatGPT" page, no report context
app.post('/api/agent/ask', verifyToken, aiChatLimiter, async (req, res) => {
  const { message, history } = req.body || {};
  await aiAgent.handleAgentChat({
    res,
    mode: 'global_chat',
    history,
    userMessage: message,
    reportContext: null,
    ...resolveAgentConfig(),
  });
});

// 3) Clean URL for the new Global AI Chat page (the file itself is also
//    reachable at /ask-ai.html via the static middleware above, but the
//    product spec asked for a clean /ask-ai path).
app.get('/ask-ai', (req, res) => res.sendFile(path.join(__dirname, 'ask-ai.html')));
app.get('/backtest', (req, res) => res.sendFile(path.join(__dirname, 'backtest.html')));

// ── Auth ──────────────────────────────────────────────────────
async function ensureAdminPromotion(uid, emailFromToken) {
  try {
    let user = await User.findOne({ uid });
    const email = (emailFromToken || '').toLowerCase();
    const isAdminEmail = ADMIN_EMAILS.includes(email);
    if (!user) {
      let displayName = '';
      try { const fb = await admin.auth().getUser(uid); displayName = fb.displayName || ''; } catch(_) {}
      user = await User.create({ uid, email, displayName, role: isAdminEmail ? 'admin' : 'user', plan: 'free', paperBalance: 1000 });
    } else if (isAdminEmail && user.role !== 'admin') {
      await User.updateOne({ uid }, { role: 'admin', email });
      user.role = 'admin';
    }
    return user;
  } catch(e) { return null; }
}

async function verifyToken(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    req.user = await admin.auth().verifyIdToken(token);
    // Auto-create user in MongoDB if missing (new Firebase users)
    let dbUser = await User.findOne({ uid: req.user.uid });
    if (!dbUser) {
      try {
        dbUser = await User.create({
          uid:          req.user.uid,
          email:        (req.user.email || '').toLowerCase(),
          displayName:  req.user.name || '',
          role:         ADMIN_EMAILS.includes((req.user.email||'').toLowerCase()) ? 'admin' : 'user',
          plan:         'free',
          paperBalance: 1000,
        });
      } catch(_) {
        dbUser = await User.findOne({ uid: req.user.uid });
      }
    }
    if (dbUser?.suspended) return res.status(403).json({ success: false, error: 'Account suspended', reason: dbUser.suspendReason });
    req.dbUser = dbUser;
    next();
  } catch(e) { res.status(401).json({ success: false, error: 'Invalid token' }); }
}

// NEW: lenient version for endpoints that stay PUBLIC (like /api/scan) but
// can show extra info WHEN a valid token happens to be present. Never
// blocks the request either way — a missing or invalid token just means
// req.uid stays undefined and the route falls back to its public behavior.
async function verifyTokenOptional(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return next();
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    req.uid = decoded.uid;
  } catch (_) { /* invalid/expired token — proceed as anonymous, not an error for a public route */ }
  next();
}

async function verifyAdmin(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    req.user = await admin.auth().verifyIdToken(token);
    const u = await ensureAdminPromotion(req.user.uid, (req.user.email || '').toLowerCase());
    if (!u || u.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin access required' });
    req.dbUser = u;
    next();
  } catch(e) { res.status(401).json({ success: false, error: 'Authentication failed' }); }
}

const PLAN_LEVEL = { free: 0, pro: 1, elite: 2, admin: 99 };
function planLevel(plan) { return PLAN_LEVEL[plan] ?? 0; }

// ============================================================
//  STANDARD API ROUTES
// ============================================================

app.get('/api/health', (req, res) => res.json({ success: true, status: 'ok', time: new Date().toISOString() }));
app.get('/api/version', (req, res) => res.json({ version:'TIME-FIX-v4', tdzFixed:true, daKlinesTimeFieldFixed:true, analysisScope:'function-level', note:'_da_klines() now includes .time on every candle — fixes "Invalid time value" crash in vwapWithBands' }));

app.get('/api/analysis', async (req, res) => {
  try {
    const pair = (req.query.pair || 'BTCUSDT').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const tf   = (req.query.tf || '1h').replace(/[^a-zA-Z0-9]/g, '');
    const r    = await fetchWithTimeout(`https://fapi.binance.com/fapi/v1/klines?symbol=${pair}&interval=${tf}&limit=100`, { timeoutMs: 8000 }); // BUG FIX: was a bare fetch() with no timeout
    if (!r.ok) return res.status(502).json({ success: false, error: `Binance error: ${await r.text()}` });
    const klines = await r.json();
    if (!Array.isArray(klines) || klines.length < 15) return res.status(502).json({ success: false, error: 'Not enough data' });
    const closes = klines.map(k => parseFloat(k[4]));
    let gains=0,losses=0;
    for (let i=1;i<=14;i++){const d=closes[i]-closes[i-1];d>=0?gains+=d:losses-=d;}
    let ag=gains/14,al=losses/14;
    for (let i=15;i<closes.length;i++){const d=closes[i]-closes[i-1];ag=(ag*13+(d>0?d:0))/14;al=(al*13+(d<0?-d:0))/14;}
    const rsi=parseFloat((100-100/(1+(al===0?100:ag/al))).toFixed(2));
    function _da_ema(data,n){const k=2/(n+1);let v=data.slice(0,n).reduce((a,b)=>a+b,0)/n;const o=[v];for(let i=n;i<data.length;i++){v=data[i]*k+v*(1-k);o.push(v);}return o;}
    const e12=_da_ema(closes,12),e26=_da_ema(closes,26);
    const ml=e12.slice(e12.length-e26.length).map((v,i)=>v-e26[i]),s9=_da_ema(ml,9);
    const macd=parseFloat(ml[ml.length-1].toFixed(4)),sig=parseFloat(s9[s9.length-1].toFixed(4));
    const bbC=closes.slice(-20),bbM=bbC.reduce((a,b)=>a+b,0)/20;
    const std=Math.sqrt(bbC.reduce((a,c)=>a+Math.pow(c-bbM,2),0)/20);
    res.json({ success:true, pair, tf, price:parseFloat(closes[closes.length-1].toFixed(4)), rsi,
      macd:{macd,signal:sig,histogram:parseFloat((macd-sig).toFixed(4))},
      bb:{upper:parseFloat((bbM+2*std).toFixed(2)),middle:parseFloat(bbM.toFixed(2)),lower:parseFloat((bbM-2*std).toFixed(2))} });
  } catch(err) { res.status(500).json({ success: false, error: err.message }); }
});

const STABLECOINS = new Set(['USDCUSDT','FDUSDUSDT','TUSDUSDT','BUSDUSDT','EURUSDT','DAIUSDT','USDPUSDT','AEURUSDT']);
function round2(v) { return Math.round(v * 100) / 100; }
// Price-appropriate rounding — a $60,000 BTC price and a $0.0003 microcap
// price need very different decimal precision; fixed .toFixed(2) would
// truncate small-cap prices to 0.
function smartRound(v) {
  if (v >= 100) return Math.round(v * 100) / 100;      // 2 decimals
  if (v >= 1) return Math.round(v * 10000) / 10000;     // 4 decimals
  return Math.round(v * 1e8) / 1e8;                      // 8 decimals
}
app.get('/api/scan', verifyTokenOptional, async (req, res) => {
  try {
    const ctrl=new AbortController();
    setTimeout(()=>ctrl.abort(),10000);
    const r=await fetch('https://api.binance.com/api/v3/ticker/24hr',{signal:ctrl.signal});
    if (!r.ok) throw new Error(`Binance error: ${r.status}`);
    const data=await r.json();
    // NEW: BTC-relative strength — cheap, comes from this SAME ticker
    // snapshot (no extra API calls). Separates "this coin actually has its
    // own momentum" from "the whole market moved together, including BTC".
    const btcTicker = data.find(c => c.symbol === 'BTCUSDT');
    const btcChange = btcTicker ? parseFloat(btcTicker.priceChangePercent) : 0;

    const results=data
      .filter(c=>c.symbol.endsWith('USDT')&&!STABLECOINS.has(c.symbol))
      .filter(c=>parseFloat(c.quoteVolume)>=15_000_000&&parseInt(c.count)>=100_000)
      .filter(c=>{const ch=parseFloat(c.priceChangePercent);return ch>=3||ch<=-3;})
      .sort((a,b)=>parseFloat(b.quoteVolume)-parseFloat(a.quoteVolume)).slice(0,20)
      .map(c=>({
        symbol:c.symbol,change:parseFloat(c.priceChangePercent),volume:parseFloat(c.quoteVolume),
        price:parseFloat(c.lastPrice),trades:parseInt(c.count),
        relativeStrengthVsBtc: round2(parseFloat(c.priceChangePercent) - btcChange), // NEW
      }));

    // NEW: RVOL (Relative Volume) — today's volume vs this coin's OWN
    // 20-day average, computed only for the already-shortlisted top-20 (not
    // the full ~500-market universe) to keep this bounded to ~20 extra
    // klines calls, reusing the existing 5-min cache so repeat scans within
    // that window don't refetch. A fixed $15M threshold treats a coin whose
    // normal volume is $200M the same as one whose normal volume is $16M —
    // RVOL tells you which of those a $20M day actually means something for.
    await Promise.all(results.map(async (coin) => {
      try {
        const daily = await fetchKlinesCached(coin.symbol, '1d', 21); // 20 prior days + today
        const vols = daily.map(k => parseFloat(k[7])); // quote asset volume
        const priorDays = vols.slice(0, -1); // exclude today (still forming)
        const avgVol = priorDays.length ? priorDays.reduce((a,b)=>a+b,0) / priorDays.length : null;
        coin.rvol = avgVol ? round2(coin.volume / avgVol) : null;
      } catch (_) { coin.rvol = null; } // best-effort — a failed RVOL lookup doesn't remove the coin from results
    }));

    // NEW: Real bid-ask spread — previously only a volume/trade-count
    // proxy for liquidity risk. bookTicker is a single lightweight call
    // per shortlisted coin (not the full market), gives the ACTUAL
    // current spread rather than an inference.
    await Promise.all(results.map(async (coin) => {
      try {
        const btRes = await fetchWithTimeout(`https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=${coin.symbol}`, { timeoutMs: 6000 }); // BUG FIX: was a bare fetch() with no timeout
        const bt = await btRes.json();
        const bid = parseFloat(bt.bidPrice), ask = parseFloat(bt.askPrice);
        coin.spreadPct = (bid > 0 && ask > 0) ? round2(100 * (ask - bid) / ask) : null;
      } catch (_) { coin.spreadPct = null; }
    }));

    // NEW: Single-candle-spike filter — flags a 24h move that's really
    // just ONE outsized 1h candle (pump-and-dump risk) vs a move spread
    // across many candles (a more structured, trend-following move).
    await Promise.all(results.map(async (coin) => {
      try {
        // BUG FIX: fetchKlinesCached returns RAW klines including the
        // currently-forming (not-yet-closed) last candle. That partial
        // candle's range is artificially small (it hasn't had a full hour
        // to move yet), which understated maxCandleMovePct right after
        // each new hour started and made isSingleCandleSpike flicker
        // inconsistently.
        // NOTE: deliberately NOT using the shared sanitizeCandles() here —
        // that function also drops any candle whose close is >30% off the
        // window's median as an "outlier". For this specific spike check
        // that would strip out exactly the real spike candle we're trying
        // to measure. Only the still-forming candle should be dropped, so
        // that one check is inlined here instead.
        const hourlyRaw = await fetchKlinesCached(coin.symbol, '1h', 24);
        const lastRaw = hourlyRaw[hourlyRaw.length - 1];
        const lastRawCloseTime = lastRaw && Number(lastRaw[6]);
        const hourly = (lastRawCloseTime && lastRawCloseTime > Date.now()) ? hourlyRaw.slice(0, -1) : hourlyRaw;
        const ranges = hourly.map(k => Math.abs(parseFloat(k[4]) - parseFloat(k[1])) / parseFloat(k[1]) * 100); // % move per candle
        const maxCandleMovePct = ranges.length ? Math.max(...ranges) : 0;
        const totalMovePct = Math.abs(coin.change);
        coin.singleCandleSpikeRatio = totalMovePct > 0 ? round2(maxCandleMovePct / totalMovePct) : null;
        coin.isSingleCandleSpike = coin.singleCandleSpikeRatio !== null && coin.singleCandleSpikeRatio > 0.6; // one candle = 60%+ of the whole day's move
      } catch (_) { coin.singleCandleSpikeRatio = null; coin.isSingleCandleSpike = false; }
    }));

    // NEW: News cross-check — only for the top 5 by volume (news APIs
    // have tighter rate limits than Binance; the shortlist is already
    // sorted by volume so this covers the coins users look at first).
    await Promise.all(results.slice(0, 5).map(async (coin) => {
      try {
        const news = await marketTools.getCryptoNews(coin.symbol);
        coin.hasRecentNews = !!(news && Array.isArray(news.articles) && news.articles.length > 0);
        coin.topHeadline = coin.hasRecentNews ? news.articles[0].title : null;
      } catch (_) { coin.hasRecentNews = false; coin.topHeadline = null; }
    }));

    // NEW: "Already in position" badge — only when a valid user token was
    // sent (see verifyTokenOptional above). A single cheap query against
    // the user's own active trades, cross-referenced against the already-
    // shortlisted symbols — not an extra API call, just a DB lookup.
    if (req.uid) {
      const activeSymbols = new Set(
        (await PT.find({ uid: req.uid, status: { $in: ['OPEN', 'PENDING_LONG', 'PENDING_SHORT', 'TP1_HIT'] } })
          .select('symbol').lean()).map(t => t.symbol)
      );
      results.forEach(coin => { coin.alreadyInPosition = activeSymbols.has(coin.symbol); });
    }

    res.json({ success:true, count:results.length, coins:results, btcChange });
  } catch(err) { res.status(500).json({ success:false, error:err.message }); }
});

// ── NEW: "Early Signals" scanner — Bollinger Squeeze + Volume Anomaly ──
// Finds coins that have NOT made a big move yet but show compressed
// volatility and/or unusual incoming volume relative to their OWN recent
// history — the opposite bias of /api/scan above, which only ever shows
// coins AFTER a ≥3% move has already happened. See the detailed rationale
// in market_tools.js's scanMarketSmart(). Public (no verifyToken) to match
// the existing /api/scan route's access level.
app.get('/api/scan-smart', async (req, res) => {
  try {
    const result = await marketTools.scanMarketSmart();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
//  CHART — candles + overlay data for the "View Chart" feature
//  Public (no verifyToken), same as /api/scan — read-only market data.
//  Deliberately does NOT call Groq — this must be fast/cheap since a
//  user can flip timeframes and scroll history repeatedly.
// ═══════════════════════════════════════════════════════════════

app.get('/api/chart/candles', async (req, res) => {
  try {
    const symbol = marketTools.data.normalizePair((req.query.symbol || 'BTCUSDT').toUpperCase());
    const interval = req.query.interval || '1h';
    const validIntervals = ['1m','5m','15m','1h','4h','1d','1w'];
    if (!validIntervals.includes(interval)) {
      return res.status(400).json({ success:false, error:'Invalid interval. Use one of: ' + validIntervals.join(', ') });
    }
    const limit = Math.min(parseInt(req.query.limit) || 500, 1000); // Binance hard cap is 1000/request
    const endTime = req.query.endTime ? parseInt(req.query.endTime) : null;

    const raw = await fetchKlinesRange(symbol, interval, limit, endTime);
    // Lightweight Charts wants { time (seconds), open, high, low, close } — and
    // volume as a separate series { time, value, color }.
    const candles = raw.map(k => ({
      time: Math.floor(k[0] / 1000),
      open: parseFloat(k[1]), high: parseFloat(k[2]), low: parseFloat(k[3]), close: parseFloat(k[4]),
    }));
    const volume = raw.map(k => ({
      time: Math.floor(k[0] / 1000),
      value: parseFloat(k[5]),
      color: parseFloat(k[4]) >= parseFloat(k[1]) ? 'rgba(0,217,126,0.5)' : 'rgba(255,59,92,0.5)',
    }));
    res.json({ success: true, symbol, interval, candles, volume, oldestTime: candles[0]?.time || null });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/chart/overlays', async (req, res) => {
  try {
    const symbol = marketTools.data.normalizePair((req.query.symbol || 'BTCUSDT').toUpperCase());
    const interval = req.query.interval || '1h';
    const validIntervals = ['1m','5m','15m','1h','4h','1d','1w'];
    if (!validIntervals.includes(interval)) {
      return res.status(400).json({ success:false, error:'Invalid interval. Use one of: ' + validIntervals.join(', ') });
    }

    // Reuse the SAME structure/indicator functions the AI analysis is built
    // on (market_tools.js) — the chart shows exactly what the AI actually
    // saw, not a separately-maintained approximation.
    const raw = await fetchKlinesRange(symbol, interval, 300, null);
    const candles = raw.map(k => ({
      time: Math.floor(k[0] / 1000),
      open: parseFloat(k[1]), high: parseFloat(k[2]), low: parseFloat(k[3]), close: parseFloat(k[4]), volume: parseFloat(k[5]),
    }));
    if (candles.length < 20) return res.json({ success:true, symbol, interval, overlays: null, note: 'Not enough candles for overlays yet.' });

    const timeAt = (idxFromEnd) => candles[idxFromEnd] ? candles[idxFromEnd].time : candles[candles.length-1].time;
    const lastTime = candles[candles.length - 1].time;

    const closes = candles.map(c => c.close);
    const lastClose = closes[closes.length - 1];
    const sr = marketTools.structure.findSupportResistanceLevels(candles)
      // BUG FIX: previously returned as a flat, unlabeled price array — the
      // chart drew every level identically, so a level that flipped from
      // support to resistance (price broke through it) looked visually
      // unchanged. Label each level fresh, every request, against the
      // CURRENT close — a broken support automatically becomes labeled
      // "resistance" here since it's recomputed from live price, not a
      // stored/stale role.
      .map(level => ({ price: level, role: level <= lastClose ? 'SUPPORT' : 'RESISTANCE' }));
    const fvgs = marketTools.structure.findFairValueGaps(candles).map(f => ({ ...f, time: timeAt(f.idx), endTime: lastTime }));
    const obs = marketTools.structure.findOrderBlocks(candles, 5).map(o => ({ ...o, time: timeAt(o.idx), endTime: lastTime }));
    const fibRetracement = marketTools.structure.fibonacciRetracement(candles);
    const fibExtensions = marketTools.structure.fibonacciExtensions(candles);
    const premiumDiscount = marketTools.structure.premiumDiscountZone(candles);
    const liquiditySweep = marketTools.structure.liquiditySweep(candles);
    const killZone = marketTools.structure.killZoneStatus();
    const oteZone = marketTools.structure.getOteZoneStatus(candles);       // NEW
    const equalHighsLows = marketTools.structure.findEqualHighsLows(candles); // NEW
    const vwap = marketTools.indicators.vwapWithBands(candles);            // NEW
    const liquidationClusters = marketMemory.getLiquidationClusters(symbol, 24, candles[candles.length - 1].close); // NEW
    const breakerBlocks = marketTools.structure.findBreakerBlocks(candles).map(b => ({ ...b, time: timeAt(b.idx), endTime: lastTime })); // NEW
    const inducement = marketTools.structure.findInducement(candles); // NEW
    const judasSwing = marketTools.structure.findJudasSwing(candles); // NEW
    const powerOf3 = marketTools.structure.powerOf3Status(candles); // NEW
    const volumeProfile = marketTools.candleReading.volumeProfile(candles); // NEW
    const vsa = marketTools.candleReading.volumeSpreadAnalysis(candles); // NEW

    // NEW: positioned BOS/CHoCH events (new detectStructureEvents — see
    // market_tools.js for why this is separate from the existing
    // detectStructure() the AI prompt uses).
    const structureEvents = marketTools.structure.detectStructureEvents(candles);

    // NEW: positioned RSI divergence pairs. rsiSeries() starts at index
    // `period` of `closes` (it needs `period` candles of warm-up before
    // the first RSI value exists) — left-pad with nulls so rsiAligned[i]
    // lines up with candles[i] directly.
    const RSI_PERIOD = 14;
    const rsiRaw = marketTools.indicators.rsiSeries(closes, RSI_PERIOD);
    const rsiAligned = new Array(candles.length - rsiRaw.length).fill(null).concat(rsiRaw);
    const rsiDivergences = marketTools.candleReading.findRsiDivergences(candles, rsiAligned);

    // NEW: numeric indicator snapshot — same values the AI analysis prompt
    // itself sees, surfaced here so the chart page can show "everything
    // the analysis used" without needing a separate RSI/MACD sub-pane.
    const indicatorSnapshot = {
      rsi: marketTools.indicators.rsiValue(closes),
      macd: marketTools.indicators.macd(closes),
      adx: marketTools.indicators.adx(candles),
      ema20: marketTools.indicators.ema(closes, 20).slice(-1)[0],
      ema50: marketTools.indicators.ema(closes, 50).slice(-1)[0],
    };

    // NEW: "Market Context" — everything /api/deep-analysis feeds the AI
    // BEYOND pure price-action indicators (funding, OI, BTC trend, news,
    // candle anatomy, volume anomaly, ATR, liquidity, and — if the 24/7
    // collector has been running long enough — recent market-memory
    // history). Fetched in parallel; each piece degrades gracefully to
    // null on its own if that particular call fails, rather than the
    // whole /api/chart/overlays request failing.
    const lastCandle = candles[candles.length - 1];
    const [fundingCtx, oiCtx, btcTrendCtx, newsCtx, memoryCtx, multiTf] = await Promise.all([
      marketTools.data.getFundingRateContext(symbol).catch(() => null),
      marketTools.data.getOpenInterestContext(symbol, candles).catch(() => null),
      marketTools.data.getBtcTrendContext().catch(() => null),
      marketTools.getCryptoNews(symbol).catch(() => null),
      Promise.resolve().then(() => marketMemory.getRecentContext(symbol, 7)).catch(() => null),
      // NEW: full 15m/1h/4h/1d indicator bundle — the SAME multi-timeframe
      // breakdown analysis.html's "Live Indicator Values" section shows
      // (RSI/MACD/EMA/BB/ATR/ADX/Structure/Pattern/Volume per timeframe).
      // Reuses getTechnicalIndicators() as-is — no AI/Groq call involved,
      // purely computed from candles, so this stays free and fast.
      marketTools.getTechnicalIndicators(symbol, 'multi').catch(() => null),
    ]);
    const volInfo = marketTools.candleReading.volumeRatio(candles);
    const marketContext = {
      funding: fundingCtx,                                   // {fundingRate, fundingBias}
      openInterest: oiCtx,                                    // {current, trend, signal, priceDir}
      btcTrend: btcTrendCtx,                                   // BTC 4H trend context
      candlePattern: marketTools.candleReading.candlePattern(lastCandle), // e.g. 'BULL_CANDLE', 'PIN_BAR_BULL'
      volumeRatio: volInfo,                                    // {ratio, spike} — current vs 20-period average
      atr: marketTools.indicators.atr(candles),                // same ATR used for SL sizing in deep-analysis
      liquidityWarning: (lastCandle.volume === 0 || (oiCtx && oiCtx.current === 0)) ? 'LOW_LIQUIDITY' : null,
      news: (newsCtx && Array.isArray(newsCtx.articles)) ? newsCtx.articles.slice(0, 3).map(a => a.title) : [],
      marketMemory: (memoryCtx && memoryCtx.available) ? memoryCtx.summary : null, // null if collector hasn't run long enough yet
    };

    res.json({
      success: true, symbol, interval,
      overlays: {
        supportResistance: sr,        // [{price, role: SUPPORT|RESISTANCE}] — labeled fresh vs current price every request
        fairValueGaps: fvgs,          // [{type, low, high, time, endTime}] — draw as boxes
        orderBlocks: obs,             // [{type, low, high, bodyLow, bodyHigh, time, endTime}] — draw as boxes
        fibonacciRetracement: fibRetracement, // {swingHigh, swingLow, f236..f786} — draw as horizontal lines
        fibonacciExtensions: fibExtensions,   // {swingHigh, swingLow, e1272..e2618} — draw as horizontal lines
        premiumDiscount,              // {equilibrium, premium75, discount25, zone} — draw as horizontal lines + label
        liquiditySweep,               // {buySideLiquidity[], sellSideLiquidity[], recentSweep} — draw as markers
        killZone,                     // {inKillZone, activeZones, significance} — draw as a badge, not a chart line
        structureEvents,              // NEW: [{type: BOS_BULLISH|BOS_BEARISH|CHOCH_BULLISH|CHOCH_BEARISH, time, price}] — draw as markers
        rsiDivergences,                // NEW: [{type: BULLISH_DIV|BEARISH_DIV, point1:{time,price}, point2:{time,price}}] — draw as connecting lines
        oteZone,                       // NEW: {direction, zoneLow, zoneHigh, inZone} — ICT Optimal Trade Entry (Fib 61.8-78.6%)
        equalHighsLows,                 // NEW: [{type: EQH|EQL, price, firstTime, lastTime, count}] — resting liquidity levels
        vwap,                           // NEW: {series:[{time,vwap,upper1,lower1,upper2,lower2}], current:{...,positionLabel}}
        liquidationClusters,            // NEW: {available, clusters:[{price,totalUsd,eventCount,side}]}
        breakerBlocks,                  // NEW: [{type:BULLISH_BREAKER|BEARISH_BREAKER, low, high, time, endTime}]
        inducement,                     // NEW: {minorLevel, majorLevel, type} | null
        judasSwing,                     // NEW: [{session, type, openPrice, note}]
        powerOf3,                       // NEW: {phase, accumulationRange, manipulationDirection, note}
        volumeProfile,                  // NEW: {poc, valueAreaHigh, valueAreaLow, rangeLow, rangeHigh}
        vsa,                            // NEW: {signal, note, volRatio, spreadRatio, closePosition}
        indicators: indicatorSnapshot,// NEW: RSI/MACD/ADX/EMA — same numbers the AI analysis prompt used
        marketContext,                 // NEW: funding/OI/BTC-trend/news/candle-pattern/volume/ATR/liquidity/market-memory
        multiTimeframe: (multiTf && multiTf.success) ? multiTf.timeframes : null, // NEW: full 15m/1h/4h/1d breakdown
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/user/status', verifyToken, async (req, res) => {
  try {
    const user=await ensureAdminPromotion(req.user.uid,(req.user.email||'').toLowerCase());
    if (!user) return res.status(500).json({ success:false, error:'Could not load user' });
    await User.updateOne({uid:req.user.uid},{lastLogin:new Date()});
    res.json({ success:true, status:{role:user.role,plan:user.plan,suspended:user.suspended,suspendReason:user.suspendReason,
      maintenance:globalSettings.maintenance||user.maintenance,
      maintenanceMsg:globalSettings.maintenance?globalSettings.maintenanceMsg:(user.maintenanceMsg||''),
      paperBalance:user.paperBalance}});
  } catch(err) { res.status(500).json({ success:false, error:err.message }); }
});

app.get('/api/signals', verifyToken, async (req, res) => {
  try {
    const user=req.dbUser,userPlan=user?user.plan:'free',userRole=user?user.role:'user';
    const pf=userRole==='admin'?{}:{plan:{$in:Object.keys(PLAN_LEVEL).filter(p=>planLevel(p)<=planLevel(userPlan))}};
    const signals=await Signal.find({active:true,...pf}).sort({createdAt:-1}).limit(50);
    res.json({ success:true, signals, data:signals });
  } catch(err) { res.status(500).json({ success:false, error:err.message }); }
});

/* GET /api/registration-status — public, checks if new registrations are allowed */
app.get('/api/registration-status', (req, res) => {
  res.json({ success: true, open: globalSettings.allowRegistrations !== false });
});

/* POST /api/reports — public bug/signal report submission */
app.post('/api/reports', async (req, res) => {
  try {
    const { category, message, context } = req.body;
    if (!message) return res.status(400).json({ success: false, error: 'Message is required.' });
    const report = await Report.create({
      reporterUid:   'anonymous',
      reporterEmail: req.body.email || '',
      category:      category || 'other',
      message:       message.slice(0, 2000),
      context:       context || '',
    });
    res.json({ success: true, data: report });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/announcement', async (req, res) => {
  try {
    const now=new Date();
    const ann=await Announcement.findOne({active:true,showFrom:{$lte:now},$or:[{showUntil:null},{showUntil:{$gte:now}}]}).sort({createdAt:-1});
    res.json({ success:true, data:ann, announcement:ann });
  } catch(err) { res.json({ success:true, data:null, announcement:null }); }
});

// ═══════════════════════════════════════════════════════════════
//  PAPER TRADING API — server-side persistence
//  Uses uid field (Firebase UID) — compatible with all frontend versions
// ═══════════════════════════════════════════════════════════════

/* ── Paper Trade Schema (inline — supports both old uid and new userUid) ── */
const paperTradeSchema2 = new mongoose.Schema({
  uid:        { type:String, required:true, index:true },
  userUid:    { type:String, index:true },  // alias for uid, kept for compat
  id:         { type:Number },              // client timestamp id (old frontend)
  symbol:     { type:String, required:true },
  pair:       { type:String, required:true },
  direction:  { type:String, enum:['LONG','SHORT'], required:true },
  entryType:  { type:String, default:'MARKET' },
  orderType:  { type:String, default:'MARKET' },
  entryPrice: { type:Number },
  entry:      { type:Number },
  tp1:        { type:Number },
  tp2:        { type:Number },
  tp3:        { type:Number },
  sl:         { type:Number },
  amount:     { type:Number },
  size:       { type:Number },
  leverage:   { type:Number, default:5 },
  notional:   Number,
  liqPrice:   Number,
  status:     { type:String, default:'OPEN' },  // no enum — allow any status string
  openTime:   String,
  openedAt:   Date,
  fillTime:   String,
  filledAt:   Date,
  closeTime:  String,
  closedAt:   Date,
  closePrice: Number,
  pnl:        Number,
  roe:        Number,
  totalPnl:   Number,
  totalRoe:   Number,
  tp1Pnl:     Number,
  tp1HitPrice:Number,
  tp1HitTime: String,
  currentSl:  Number,
  trailOffset:Number,
  triggerPrice: Number,
  remainingSize: Number,
  // ── FIX: these fields were being written via PT.create({...}) for
  // several features (Break-Even ATR buffer, LIMIT order auto-expiry,
  // risk-based sizing, signal outcome tracking) but were NEVER ACTUALLY
  // PERSISTED — this schema (paperTradeSchema2) is the one really in use
  // (see the mongoose.models.PaperTrade fallback below), and it didn't
  // define these fields yet. Mongoose silently drops any field not
  // declared in the schema on save — no error, just quietly gone. Adding
  // them here is the real fix; models/PaperTrade.js (a separate,
  // never-`require`'d file) was NOT the live schema and editing it alone
  // did nothing.
  entryAtr:        Number,
  expiresAt:       Date,
  sizingMethod:    { type:String, enum:['MANUAL','RISK_BASED'], default:'MANUAL' },
  riskPct:         Number,
  confluenceScore: Number,
  grade:           String,
  // engine bookkeeping (previously silently dropped by mongoose: not in schema)
  tp1HitAt:        Date,
  beActive:        Boolean,
  closeReason:     String,
}, { timestamps:true });

const paperBalanceSchema2 = new mongoose.Schema({
  uid:     { type:String, required:true, unique:true, index:true },
  balance: { type:Number, default:1000 },
}, { timestamps:true });

// Use existing models if already registered (avoid OverwriteModelError on hot reload)
const PT  = mongoose.models.PaperTrade   || mongoose.model('PaperTrade',   paperTradeSchema2);
const PB  = mongoose.models.PaperBalance || mongoose.model('PaperBalance', paperBalanceSchema2);

/* ── Unified auth middleware for paper trade routes ── */
async function ptAuth(req, res, next) {
  const auth = (req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return res.status(401).json({ success:false, error:'Unauthorized' });
  try {
    const decoded = await admin.auth().verifyIdToken(auth.slice(7));
    req.uid = decoded.uid;
    next();
  } catch(e) { res.status(401).json({ success:false, error:'Invalid token' }); }
}

/* ── Helper: find trades by uid OR userUid ── */
function uidQuery(uid) {
  return { $or: [{ uid }, { userUid: uid }] };
}

/* GET /api/paper/trades — get all trades */
app.get('/api/paper/trades', ptAuth, async (req, res) => {
  try {
    await maybeRunTPSL();
    const trades = await PT.find(uidQuery(req.uid)).sort({ id:-1, openedAt:-1, createdAt:-1 }).lean();
    // Normalize: ensure both entryPrice and entry fields exist
    const normalized = trades.map(t => ({
      ...t,
      entryPrice: t.entryPrice || t.entry || 0,
      entry:      t.entry      || t.entryPrice || 0,
      amount:     t.amount     || t.size || 0,
      size:       t.size       || t.amount || 0,
      symbol:     normalizePair(t.symbol || t.pair),
      pair:       normalizePair(t.pair   || t.symbol),
    }));
    res.json({ success:true, trades:normalized });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

// Also expose as /api/paper-trades (some pages use this URL)
app.get('/api/paper-trades', ptAuth, async (req, res) => {
  try {
    await maybeRunTPSL();
    const [trades, pb] = await Promise.all([
      PT.find(uidQuery(req.uid)).sort({ id:-1, openedAt:-1, createdAt:-1 }).lean(),
      PB.findOne({ uid: req.uid }),
    ]);
    const normalized = trades.map(t => ({
      ...t,
      entryPrice: t.entryPrice || t.entry || 0,
      entry:      t.entry      || t.entryPrice || 0,
      amount:     t.amount     || t.size || 0,
      size:       t.size       || t.amount || 0,
      symbol:     normalizePair(t.symbol || t.pair),
      pair:       normalizePair(t.pair   || t.symbol),
    }));
    const balance = pb?.balance ?? 1000;
    // Return both field names for compatibility
    res.json({ success:true, trades:normalized, data:normalized, balance });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* POST /api/paper/trades — open new trade (old frontend format) */
app.post('/api/paper/trades', ptAuth, async (req, res) => {
  try {
    const b = req.body;
    // Ensure both field-name variants are stored
    const tradeData = {
      uid:        req.uid,
      userUid:    req.uid,
      id:         b.id || Date.now(),
      symbol:     normalizePair(b.symbol || b.pair),
      pair:       normalizePair(b.pair   || b.symbol),
      direction:  b.direction,
      entryType:  b.entryType  || b.orderType || 'MARKET',
      orderType:  b.orderType  || b.entryType || 'MARKET',
      entryPrice: b.entryPrice || b.entry || 0,
      entry:      b.entry      || b.entryPrice || 0,
      tp1: b.tp1, tp2: b.tp2, tp3: b.tp3, sl: b.sl,
      amount:   b.amount || b.size || 0,
      size:     b.size   || b.amount || 0,
      leverage: Math.min(Math.max(parseInt(b.leverage)||5, 1), MAX_LEVERAGE),
      notional: b.notional,
      liqPrice: b.liqPrice,
      status:   b.status || (
        (b.entryType==='LIMIT'||b.orderType==='LIMIT')
          ? (b.direction === 'SHORT' ? 'PENDING_SHORT' : 'PENDING_LONG')
          : 'OPEN'
      ),
      openTime: b.openTime || new Date().toISOString(),
      openedAt: b.openedAt ? new Date(b.openedAt) : new Date(),
      fillTime: b.fillTime,
      triggerPrice: b.triggerPrice,
      remainingSize: b.remainingSize || b.size || b.amount,
    };
    const trade = await PT.create(tradeData);
    res.json({ success:true, trade });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* POST /api/paper/trade (singular) — new analysis.html format */
app.post('/api/paper/trade', ptAuth, async (req, res) => {
  try {
    const b = req.body;
    if (!b.pair || !b.direction || !['LONG','SHORT'].includes(b.direction))
      return res.status(400).json({ success:false, error:'Invalid pair or direction.' });

    const entryPrice = parseFloat(b.entry || b.entryPrice) || 0;
    const lev        = Math.min(Math.max(parseInt(b.leverage)||10, 1), MAX_LEVERAGE);
    const slPrice     = parseFloat(b.sl) || null;

    // NEW: Risk-based position sizing. If the client sends riskPct (e.g. 2
    // for "risk 2% of my balance on this trade") AND we have both entry
    // and SL, size is DERIVED from actual risk distance instead of being a
    // flat manual number — a tight SL gets a bigger size, a wide SL gets a
    // smaller size, so the DOLLAR risk is what stays constant, not the
    // position size. Falls back to the manual `size`/`amount` field
    // exactly as before if riskPct isn't sent (fully backward-compatible).
    let size = parseFloat(b.size || b.amount) || 100;
    let sizingMethod = 'MANUAL';
    const riskPct = parseFloat(b.riskPct);
    if (riskPct > 0 && entryPrice > 0 && slPrice > 0) {
      let pb0 = await PB.findOne({ uid: req.uid });
      if (!pb0) pb0 = await PB.create({ uid: req.uid, balance: 1000 });
      const slDistancePct = Math.abs(entryPrice - slPrice) / entryPrice; // e.g. 0.02 = 2% away
      if (slDistancePct > 0) {
        const riskDollars = pb0.balance * (Math.min(riskPct, 10) / 100); // hard-cap 10% risk/trade regardless of what's sent
        const computedSize = riskDollars / (slDistancePct * lev);
        // Sanity bounds: never below $10, never above the account balance itself
        size = Math.max(10, Math.min(computedSize, pb0.balance));
        sizingMethod = 'RISK_BASED';
      }
    }

    const isLimit    = (b.orderType||'MARKET') === 'LIMIT';
    const statusVal  = isLimit
      ? (b.direction==='LONG' ? 'PENDING_LONG' : 'PENDING_SHORT')
      : 'OPEN';
    // BUG FIX (Infinite Pending): LIMIT orders now expire after 4 hours
    // instead of staying PENDING forever — by the time a stale limit order
    // finally fills hours/days later, the original analysis and market
    // structure it was based on may be completely invalid.
    const LIMIT_ORDER_TTL_MS = (globalSettings.limitOrderExpiryHours || 4) * 60 * 60 * 1000;
    const expiresAt  = isLimit ? new Date(Date.now() + LIMIT_ORDER_TTL_MS) : null;
    // BUG FIX (Strict Break-Even): capture the ATR this trade's SL/TP were
    // based on, so TP1's break-even move can use a noise buffer instead of
    // an exact-entry stop (see runTPSLCheck).
    const entryAtr   = parseFloat(b.entryAtr) || null;

    // Balance check
    let pb = await PB.findOne({ uid: req.uid });
    if (!pb) pb = await PB.create({ uid: req.uid, balance: 1000 });
    if (pb.balance < size)
      return res.json({ success:false, error:`Insufficient balance ($${pb.balance.toFixed(2)} available).` });

    // NEW: Duplicate trade protection — warns/blocks a second OPEN/PENDING
    // trade on the same symbol for the same user, to avoid accidental
    // double-entry (double-click) or unintentionally stacking exposure on
    // one coin. Client can pass allowDuplicate:true to proceed anyway
    // (e.g. an intentional scale-in) — default is to block.
    if (!b.allowDuplicate) {
      const existing = await PT.findOne({
        uid: req.uid,
        symbol: normalizePair(b.pair),
        status: { $in: ['OPEN', 'PENDING_LONG', 'PENDING_SHORT', 'TP1_HIT'] },
      });
      if (existing) {
        return res.json({
          success: false,
          error: `You already have an active ${existing.direction} trade on ${normalizePair(b.pair)} (status: ${existing.status}). Close it first, or resend with allowDuplicate:true to add another position anyway.`,
          duplicateTradeId: existing.id,
        });
      }
    }

    const trade = await PT.create({
      uid:        req.uid,
      userUid:    req.uid,
      id:         b.id || Date.now(),
      symbol:     normalizePair(b.pair),
      pair:       normalizePair(b.pair),
      direction:  b.direction,
      entryType:  b.orderType || 'MARKET',
      orderType:  b.orderType || 'MARKET',
      entryPrice: entryPrice,
      entry:      entryPrice,
      triggerPrice: parseFloat(b.triggerPrice) || entryPrice,
      tp1: parseFloat(b.tp1)||null, tp2: parseFloat(b.tp2)||null,
      tp3: parseFloat(b.tp3)||null, sl: slPrice,
      amount:   size, size, leverage: lev,
      sizingMethod, riskPct: sizingMethod === 'RISK_BASED' ? Math.min(riskPct, 10) : null, // NEW
      notional: entryPrice ? parseFloat((size * lev).toFixed(4)) : 0,
      liqPrice: entryPrice
        ? parseFloat((b.direction === 'LONG'
            ? entryPrice * (1 - 1/lev * 0.9)
            : entryPrice * (1 + 1/lev * 0.9)).toFixed(4))
        : 0,
      remainingSize: size,
      status:   statusVal,
      entryAtr, expiresAt,
      confluenceScore: parseInt(b.confluenceScore) || null, // NEW — for signal outcome tracking
      grade: b.grade || null,                                 // NEW
      openTime: new Date().toISOString(),
      openedAt: new Date(),
      fillTime: isLimit ? null : new Date().toISOString(),
      filledAt: isLimit ? null : new Date(),
    });

    // Deduct from balance
    await PB.updateOne({ uid: req.uid }, { $inc: { balance: -size } });

    try { broadcastToAll({ type:'paper_trade_opened', trade, uid: req.uid }); } catch(_) {}
    res.json({ success:true, trade, message:'Trade opened!' });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* PATCH /api/paper/trades/:id — update by numeric id (old frontend) */
app.patch('/api/paper/trades/:id', ptAuth, async (req, res) => {
  try {
    const numId = parseInt(req.params.id);
    const trade = await PT.findOneAndUpdate(
      { ...uidQuery(req.uid), id: numId },
      { $set: Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => ['sl','currentSl','tp1','tp2','tp3','notes'].includes(k))) }, // whitelist: clients may no longer write pnl/status/balance-affecting fields
      { new: true }
    );
    if (!trade) return res.status(404).json({ success:false, error:'Trade not found' });
    res.json({ success:true, trade });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* PATCH /api/paper/trade/:id/close — close by MongoDB _id (new frontend) */
app.patch('/api/paper/trade/:id/close', ptAuth, async (req, res) => {
  try {
    // BUG FIX: smart id detection — ObjectId or numeric
    const isObjectId = /^[a-f\d]{24}$/i.test(req.params.id);
    const numericId  = parseInt(req.params.id);
    const idFilter   = isObjectId
      ? { _id: req.params.id }
      : { id: numericId || 0 };
    const filter = { $and: [ uidQuery(req.uid), idFilter ] };
    // Auto-calculate pnl if not provided but closePrice is given
    const tradeBeforeClose = await PT.findOne(filter).lean();
    if (!tradeBeforeClose) return res.status(404).json({ success:false, error:'Trade not found' });

    if (!['OPEN','TP1_HIT'].includes(tradeBeforeClose.status)) return res.status(400).json({ success:false, error:'Trade is not open.' });
    // Use the SERVER-side live price; the client-sent price/pnl is no longer trusted (it could be forged).
    const symForClose = normalizePair(tradeBeforeClose.pair || tradeBeforeClose.symbol);
    const livePx      = await getLivePrice(symForClose);
    const closePrice  = livePx || parseFloat(req.body.closePrice) || 0;
    if (!closePrice) return res.status(502).json({ success:false, error:'Could not determine a live price. Try again.' });
    const entryPrice  = tradeBeforeClose.entryPrice || tradeBeforeClose.entry || 0;
    // remainingSize = margin still open (smaller after the TP1 partial close)
    const tradeSize   = tradeBeforeClose.remainingSize || tradeBeforeClose.size || tradeBeforeClose.amount || 0;
    const leverage    = tradeBeforeClose.leverage || 1;
    const isLong      = tradeBeforeClose.direction === 'LONG';
    const notional    = tradeSize * leverage;
    let remainderPnl  = (isLong ? (closePrice - entryPrice) / entryPrice : (entryPrice - closePrice) / entryPrice) * notional - roundFee(notional);
    remainderPnl      = Math.max(remainderPnl, -tradeSize); // cannot lose more than the margin
    remainderPnl      = parseFloat(remainderPnl.toFixed(4));
    const pnl         = parseFloat((remainderPnl + (tradeBeforeClose.tp1Pnl || 0)).toFixed(4)); // TOTAL trade pnl incl. banked TP1
    const baseMargin  = tradeBeforeClose.size || tradeBeforeClose.amount || tradeSize || 1;
    const roe         = parseFloat((pnl / baseMargin * 100).toFixed(2));

    const patch = { status:'CLOSED', closePrice, pnl, totalPnl: pnl, roe, totalRoe: roe, closeReason:'MANUAL',
      closedAt: new Date(), closeTime: new Date().toISOString() };
    const trade = await PT.findOneAndUpdate({ ...filter, status: tradeBeforeClose.status }, { $set: patch }, { new: true });
    if (!trade) return res.status(409).json({ success:false, error:'Trade was already updated (closed by the engine?). Refresh.' });

    // refund remaining margin + remainder pnl (tp1Pnl was already credited when TP1 hit)
    if (tradeSize > 0) await PB.updateOne({ uid: req.uid }, { $inc: { balance: Math.max(0, tradeSize + remainderPnl) } }, { upsert: true });
    res.json({ success:true, trade, pnl, roe });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* PATCH /api/paper/trade/:id/cancel — cancel pending order */
app.patch('/api/paper/trade/:id/cancel', ptAuth, async (req, res) => {
  try {
    // BUG FIX: smart id detection — ObjectId or numeric
    const isObjectId = /^[a-f\d]{24}$/i.test(req.params.id);
    const numericId  = parseInt(req.params.id);
    const idFilter   = isObjectId
      ? { _id: req.params.id }
      : { id: numericId || 0 };
    const filter = { $and: [ uidQuery(req.uid), idFilter ] };
    // FIX: only a still-PENDING order can be cancelled (and refunded). Previously any trade could be
    // "cancelled" repeatedly and the margin refunded every time.
    const trade = await PT.findOneAndUpdate({ $and: [filter, { status: { $in: ['PENDING_LONG','PENDING_SHORT'] } }] },
      { $set: { status:'CANCELLED', closedAt:new Date(), closeTime:new Date().toISOString() } },
      { new: true }
    );
    if (!trade) return res.status(404).json({ success:false, error:'Pending order not found (already filled, closed or cancelled).' });
    // Refund size to balance
    const size = trade.size || trade.amount || 0;
    if (size > 0) await PB.updateOne({ uid: req.uid }, { $inc: { balance: size } });
    res.json({ success:true, trade });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* DELETE /api/paper/trades/:id — delete by numeric id */
app.delete('/api/paper/trades/:id', ptAuth, async (req, res) => {
  try {
    const numId = parseInt(req.params.id);
    await PT.findOneAndDelete({ ...uidQuery(req.uid), id: numId });
    res.json({ success:true });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* DELETE /api/paper/trades — clear closed trades */
app.delete('/api/paper/trades', ptAuth, async (req, res) => {
  try {
    const { scope } = req.body || {};
    if (scope === 'all') {
      await PT.deleteMany(uidQuery(req.uid));
    } else {
      const closedStatuses = ['TP2','TP2_HIT','TP3_HIT','BE_CLOSE','TRAIL_WIN','SL','SL_HIT','CLOSED','CANCELLED'];
      await PT.deleteMany({ ...uidQuery(req.uid), status: { $in: closedStatuses } });
    }
    res.json({ success:true });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* GET /api/paper/balance */
app.get('/api/paper/balance', ptAuth, async (req, res) => {
  try {
    let [pb, user] = await Promise.all([
      PB.findOne({ uid: req.uid }),
      User.findOne({ uid: req.uid }).lean(),
    ]);
    if (!pb) pb = await PB.create({ uid: req.uid, balance: 1000 });
    res.json({
      success: true,
      balance: pb.balance,
      hasSetInitialBalance: user?.hasSetInitialBalance ?? false,
    });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* PUT /api/paper/balance — set balance (old frontend) */
app.put('/api/paper/balance', ptAuth, async (req, res) => {
  try {
    const bal = parseFloat(req.body.balance);
    if (isNaN(bal) || bal < 0) return res.status(400).json({ success:false, error:'Invalid balance' });
    const pb = await PB.findOneAndUpdate({ uid: req.uid }, { balance: bal }, { upsert:true, new:true });
    res.json({ success:true, balance: pb.balance });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* POST /api/paper/balance/set — set balance (new frontend) */
app.post('/api/paper/balance/set', ptAuth, async (req, res) => {
  try {
    const bal = parseFloat(req.body.amount || req.body.balance);
    if (isNaN(bal) || bal < 1 || bal > 1_000_000)
      return res.status(400).json({ success:false, error:'Amount must be between 1 and 1,000,000.' });
    const [pb] = await Promise.all([
      PB.findOneAndUpdate({ uid: req.uid }, { balance: bal }, { upsert:true, new:true }),
      User.findOneAndUpdate({ uid: req.uid }, { hasSetInitialBalance: true }),
    ]);
    res.json({ success:true, balance: pb.balance });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

/* GET /api/paper/balance/my-requests (stub — keeps old routes alive) */
app.get('/api/paper/balance/my-requests', ptAuth, async (req, res) => {
  res.json({ success:true, requests:[] });
});

/* POST /api/paper/balance/request — user submits a balance reset/custom request */
app.post('/api/paper/balance/request', ptAuth, async (req, res) => {
  try {
    const amount = parseFloat(req.body.amount);
    if (isNaN(amount) || amount < 100 || amount > 1_000_000)
      return res.status(400).json({ success:false, error:'Amount must be 100 – 1,000,000 USDT.' });
    const reason = (req.body.reason || '').trim().slice(0, 300);
    const [user, pb] = await Promise.all([
      User.findOne({ uid: req.uid }).lean(),
      PB.findOne({ uid: req.uid }),
    ]);
    const BR_m = mongoose.models.BalanceRequest || require('./models/BalanceRequest');
    await BR_m.create({
      userUid:         req.uid,
      userEmail:       user?.email       || '',
      displayName:     user?.displayName || '',
      requestType:     'CUSTOM',
      requestedAmount: amount,
      currentBalance:  pb?.balance ?? 1000,
      reason,
      status: 'pending',
    });
    res.json({ success:true });
  } catch(e) { res.status(500).json({ success:false, error:e.message }); }
});

// ── Trade Monitor ─────────────────────────────────────────────
// Context-aware re-analysis for an open trade: HOLD / DCA / CLOSE / MOVE_SL
// ═══════════════════════════════════════════════════════════════
//  DEEP ANALYSIS — Full multi-timeframe AI analysis
// ═══════════════════════════════════════════════════════════════
app.post('/api/deep-analysis', verifyToken, async (req, res) => {
  // DEFINITIVE FIX: Declare analysis at function scope (outside try block)
  // This eliminates ANY possibility of TDZ — analysis is always 'null' until assigned,
  // never "not initialized". Fixes "Cannot access 'analysis' before initialization" on re-analyze.
  let analysis = null;

  // ── Analysis helper functions (declared at handler scope, NOT inside try block) ──
  // CRITICAL FIX: Function declarations inside try{} blocks cause V8 block-scope
  // hoisting quirks that trigger "Cannot access 'analysis' before initialization"
  // on re-analysis of the same coin. Moving them here (handler scope) fully fixes it.
  async function _da_klines(sym, interval, limit=200, skipCache=false) {
    const r = await fetchKlinesCached(sym, interval, limit, 3, skipCache);
    // BUG FIX: this candle shape was missing `.time` entirely. Several
    // newer functions (vwapWithBands, findJudasSwing, powerOf3Status,
    // findEqualHighsLows, findInducement, findBreakerBlocks) need it —
    // vwapWithBands does `new Date(c.time * 1000).toISOString()` per
    // candle, and `undefined * 1000 = NaN` produces an Invalid Date,
    // which throws "RangeError: Invalid time value" the moment it's
    // called — exactly the error seen in production. The other
    // functions above don't crash on a missing `.time` (comparisons
    // against `undefined` just evaluate false), but they silently
    // returned empty/no-op results instead of doing anything — a
    // quieter but equally real bug. `k[0]` is the candle's open time in
    // milliseconds from Binance; converting to seconds matches the
    // convention used everywhere else (chart routes, market_memory.js).
    return sanitizeCandles(r).map(k=>({
      time:Math.floor(k[0]/1000),
      open:parseFloat(k[1]),high:parseFloat(k[2]),low:parseFloat(k[3]),
      close:parseFloat(k[4]),volume:parseFloat(k[5])
    }));
  }
  function _da_ema(arr, n) {
    if (arr.length < n) return []; // FIX: was returning [lastValue] -> fake EMA200 == price on young coins
    const k=2/(n+1); let v=arr.slice(0,n).reduce((a,b)=>a+b,0)/n;
    const out=[v]; for(let i=n;i<arr.length;i++){v=arr[i]*k+v*(1-k);out.push(v);} return out;
  }
  function _da_rsi(closes, period=14) {
    if(closes.length < period+2) return 50;
    let g=0,l=0;
    for(let i=1;i<=period;i++){const d=closes[i]-closes[i-1];d>=0?g+=d:l-=d;}
    let ag=g/period,al=l/period;
    for(let i=period+1;i<closes.length;i++){const d=closes[i]-closes[i-1];ag=(ag*(period-1)+(d>0?d:0))/period;al=(al*(period-1)+(d<0?-d:0))/period;}
    if(al===0) return 100;
    if(ag===0) return 0;
    return parseFloat((100-100/(1+ag/al)).toFixed(2));
  }
  function _da_macd(closes) {
    if (closes.length < 35) return {macd:0,signal:0,histogram:0,prevHistogram:0};
    const e12=_da_ema(closes,12),e26=_da_ema(closes,26);
    const ml=e12.slice(e12.length-e26.length).map((v,i)=>v-e26[i]);
    const s9=_da_ema(ml,9);
    const h=ml[ml.length-1]-s9[s9.length-1];
    const ph=ml[ml.length-2]-s9[s9.length-2];
    return {macd:parseFloat(ml[ml.length-1].toFixed(6)),signal:parseFloat(s9[s9.length-1].toFixed(6)),histogram:parseFloat(h.toFixed(6)),prevHistogram:parseFloat(ph.toFixed(6))};
  }
  function _da_bb(closes,n=20) {
    const s=closes.slice(-n),m=s.reduce((a,b)=>a+b,0)/n;
    const std=Math.sqrt(s.reduce((a,c)=>a+Math.pow(c-m,2),0)/n);
    return {upper:parseFloat((m+2*std).toFixed(4)),middle:parseFloat(m.toFixed(4)),lower:parseFloat((m-2*std).toFixed(4))};
  }
  function _da_atr(candles,n=14) {
    if (candles.length < n+1) return 0;
    const trs=candles.slice(1).map((c,i)=>Math.max(c.high-c.low,Math.abs(c.high-candles[i].close),Math.abs(c.low-candles[i].close)));
    let atr=trs.slice(0,n).reduce((a,b)=>a+b,0)/n;
    for(let i=n;i<trs.length;i++) atr=(atr*(n-1)+trs[i])/n;
    return parseFloat(atr.toFixed(6));
  }
  function _da_structure(candles) {
    if(candles.length<20) return 'NEUTRAL';
    const recent=candles.slice(-20);
    const mid=Math.floor(recent.length/2);
    const prev=recent.slice(0,mid), curr=recent.slice(mid);
    const phH=Math.max(...prev.map(c=>c.high)), plL=Math.min(...prev.map(c=>c.low));
    const cH=Math.max(...curr.map(c=>c.high)), cL=Math.min(...curr.map(c=>c.low));
    const lastClose=candles[candles.length-1].close;
    if(lastClose>phH&&cH>phH) return 'BOS_BULLISH';
    if(lastClose<plL&&cL<plL) return 'BOS_BEARISH';
    if(cH>phH) return 'CHOCH_BULLISH';
    if(cL<plL) return 'CHOCH_BEARISH';
    return 'NEUTRAL';
  }
  function _da_fvgs(candles) {
    const result=[];
    for(let i=2;i<candles.length;i++){
      const prev=candles[i-2],curr=candles[i];
      if(curr.low>prev.high){
        // BULL FVG: gap [prev.high → curr.low]. Mitigated if any later candle's low enters the gap.
        const mitigated=candles.slice(i+1).some(c=>c.low<curr.low);
        if(!mitigated) result.push({type:'BULL',low:prev.high,high:curr.low,idx:i});
      } else if(curr.high<prev.low){
        // BEAR FVG: gap [curr.high → prev.low]. Mitigated if any later candle's high enters the gap.
        const mitigated=candles.slice(i+1).some(c=>c.high>curr.high);
        if(!mitigated) result.push({type:'BEAR',low:curr.high,high:prev.low,idx:i});
      }
    }
    return result.slice(-5);
  }
  function _da_srLevels(candles,n=5) {
    const pivots=[];
    const lastClose=candles[candles.length-1].close;
    for(let i=n;i<candles.length-n;i++){
      const w=candles.slice(i-n,i+n+1);
      if(candles[i].high===Math.max(...w.map(c=>c.high))) pivots.push(candles[i].high);
      if(candles[i].low ===Math.min(...w.map(c=>c.low)))  pivots.push(candles[i].low);
    }
    const unique=[...new Set(pivots.map(p=>parseFloat(p.toFixed(4))))].sort((a,b)=>a-b);
    // Return 3 nearest support levels below + 3 nearest resistance levels above
    const below=unique.filter(p=>p<=lastClose).slice(-3);
    const above=unique.filter(p=>p>lastClose).slice(0,3);
    return [...below,...above].sort((a,b)=>a-b);
  }
  function _da_orderBlock(candles) {
    for(let i=candles.length-3;i>=0;i--){
      const c=candles[i],nx=candles[i+1];
      if(nx.close>c.high&&nx.close-nx.open>0){
        // BULL_OB: price must not have closed below OB low after formation
        const mitigated=candles.slice(i+2).some(cand=>cand.close<c.low);
        if(!mitigated) return {type:'BULL_OB',low:c.low,high:c.high};
      }
      if(nx.close<c.low&&nx.open-nx.close>0){
        // BEAR_OB: price must not have closed above OB high after formation
        const mitigated=candles.slice(i+2).some(cand=>cand.close>c.high);
        if(!mitigated) return {type:'BEAR_OB',low:c.low,high:c.high};
      }
    }
    return null;
  }
  function _da_volRatio(candles,n=20) {
    if(candles.length<n+1) return {ratio:1,spike:false};
    const vols=candles.map(c=>c.volume);
    const avg=vols.slice(-n-1,-1).reduce((a,b)=>a+b,0)/n;
    if(avg===0) return {ratio:1,spike:false};
    const last=vols[vols.length-1];
    const ratio=parseFloat((last/avg).toFixed(2));
    return {ratio,spike:ratio>2};
  }
  function _da_candlePattern(c) {
    const body=Math.abs(c.close-c.open),range=c.high-c.low;
    if(range===0) return 'DOJI';
    if(body/range<0.1) return 'DOJI';
    const upper=c.high-Math.max(c.open,c.close),lower=Math.min(c.open,c.close)-c.low;
    if(c.close>c.open){
      if(lower>body*2) return 'PIN_BAR_BULL';
      return 'BULL_CANDLE';
    } else {
      if(upper>body*2) return 'PIN_BAR_BEAR';
      return 'BEAR_CANDLE';
    }
  }
  function _da_rsiDiv(candles,rsiArr) {
    if(candles.length<10||rsiArr.length<10) return 'NONE';
    const n=Math.min(candles.length,rsiArr.length,20);
    const pHigh=candles.slice(-n).map(c=>c.high);   // highs for bearish div
    const pLow =candles.slice(-n).map(c=>c.low);    // lows for bullish div
    const pR=rsiArr.slice(-n);
    const half=Math.floor(n/2);
    const prevPriceHigh=Math.max(...pHigh.slice(0,half));
    const prevPriceLow =Math.min(...pLow.slice(0,half));
    const currPriceHigh=Math.max(...pHigh.slice(half));
    const currPriceLow =Math.min(...pLow.slice(half));
    const prevRsiHigh  =Math.max(...pR.slice(0,half));
    const prevRsiLow   =Math.min(...pR.slice(0,half));
    const currRsiHigh  =Math.max(...pR.slice(half));
    const currRsiLow   =Math.min(...pR.slice(half));
    if(currPriceHigh>prevPriceHigh&&currRsiHigh<prevRsiHigh) return 'BEARISH_DIV';
    if(currPriceLow<prevPriceLow&&currRsiLow>prevRsiLow)     return 'BULLISH_DIV';
    return 'NONE';
  }
  function _da_rsiArray(closes, period=14) {
    if (closes.length < period + 1) return [];
    const out = [];
    let g=0, l=0;
    for (let i=1; i<=period; i++) { const d=closes[i]-closes[i-1]; d>=0?g+=d:l-=d; }
    let ag=g/period, al=l/period;
    // Edge case: if both gains and losses are 0 (no price movement), RSI = 50 (neutral)
    out.push(ag===0&&al===0 ? 50 : parseFloat((100-100/(1+(al===0?Infinity:ag/al))).toFixed(2)));
    for (let i=period+1; i<closes.length; i++) {
      const d=closes[i]-closes[i-1];
      ag=(ag*(period-1)+(d>0?d:0))/period;
      al=(al*(period-1)+(d<0?-d:0))/period;
      out.push(ag===0&&al===0 ? 50 : parseFloat((100-100/(1+(al===0?Infinity:ag/al))).toFixed(2)));
    }
    return out;
  }


  // ══════════════════════════════════════════════════════════════
  // ADVANCED INDICATORS — ADX, Multiple OBs, Fibonacci, Open Interest
  // ══════════════════════════════════════════════════════════════

  // ── ADX (Average Directional Index) — Full Wilder implementation ──
  // Returns: { adx, plusDI, minusDI, trend, strength }
  // ADX > 25 = trending | ADX < 20 = ranging | ADX > 50 = strong trend
  // +DI > -DI = bullish momentum | -DI > +DI = bearish momentum
  function _da_adx(candles, period = 14) {
    if (candles.length < period * 2 + 1) return { adx: 0, plusDI: 0, minusDI: 0, trend: 'RANGING', strength: 'WEAK' };

    const trArr = [], plusDM = [], minusDM = [];
    for (let i = 1; i < candles.length; i++) {
      const curr = candles[i], prev = candles[i - 1];
      const highDiff = curr.high - prev.high;
      const lowDiff  = prev.low  - curr.low;
      const tr = Math.max(curr.high - curr.low, Math.abs(curr.high - prev.close), Math.abs(curr.low - prev.close));
      trArr.push(tr);
      plusDM.push(highDiff > 0 && highDiff > lowDiff ? highDiff : 0);
      minusDM.push(lowDiff > 0 && lowDiff > highDiff ? lowDiff : 0);
    }

    // Wilder's smoothed SUM (not average) — used for DM/TR where ratio cancels the period scaling
    function wilderSmooth(arr, p) {
      let sum = arr.slice(0, p).reduce((a, b) => a + b, 0);
      const out = [sum];
      for (let i = p; i < arr.length; i++) {
        sum = sum - sum / p + arr[i];
        out.push(sum);
      }
      return out;
    }

    const smoothTR  = wilderSmooth(trArr, period);
    const smoothPDM = wilderSmooth(plusDM, period);
    const smoothMDM = wilderSmooth(minusDM, period);

    const dxArr = [];
    for (let i = 0; i < smoothTR.length; i++) {
      if (smoothTR[i] === 0) { dxArr.push(0); continue; }
      const pdi = 100 * smoothPDM[i] / smoothTR[i];
      const mdi = 100 * smoothMDM[i] / smoothTR[i];
      const dx  = Math.abs(pdi - mdi) / (pdi + mdi || 1) * 100;
      dxArr.push(dx);
    }

    const adxArr = wilderSmooth(dxArr, period);
    // FIXED: wilderSmooth returns smoothed SUM ≈ period × mean(DX). Divide by period for true ADX (0-100).
    const adxVal  = parseFloat((adxArr[adxArr.length - 1] / period).toFixed(2));
    const lastTR  = smoothTR[smoothTR.length - 1];
    const plusDIv = lastTR ? parseFloat((100 * smoothPDM[smoothPDM.length - 1] / lastTR).toFixed(2)) : 0;
    const minDIv  = lastTR ? parseFloat((100 * smoothMDM[smoothMDM.length - 1] / lastTR).toFixed(2)) : 0;

    const trend    = adxVal > 25 ? (plusDIv > minDIv ? 'TRENDING_BULL' : 'TRENDING_BEAR') : 'RANGING';
    const strength = adxVal > 50 ? 'VERY_STRONG' : adxVal > 35 ? 'STRONG' : adxVal > 25 ? 'MODERATE' : adxVal > 15 ? 'WEAK' : 'NO_TREND';

    return { adx: adxVal, plusDI: plusDIv, minusDI: minDIv, trend, strength };
  }

  // ── Multiple Order Blocks — up to 5 valid unmitigated OBs ──
  // BULL_OB: last bearish candle before a strong bullish impulse, price hasn't closed below OB low
  // BEAR_OB: last bullish candle before a strong bearish impulse, price hasn't closed above OB high
  function _da_orderBlocks(candles, maxCount = 5) {
    const lastClose = candles[candles.length - 1].close;
    const obs = [];
    // Minimum impulse: next candle body > 0.5× average body
    const avgBody = candles.slice(-30).reduce((s, c) => s + Math.abs(c.close - c.open), 0) / 30;
    const minImpulse = avgBody * 0.5;

    for (let i = candles.length - 4; i >= 1; i--) {
      if (obs.length >= maxCount) break;
      const ob   = candles[i];
      const next = candles[i + 1];
      const impulseBody = Math.abs(next.close - next.open);
      if (impulseBody < minImpulse) continue;

      // BULL_OB: ob is bearish, next is strong bullish, price still above OB low
      if (ob.close < ob.open && next.close > next.open && next.close > ob.high) {
        if (lastClose > ob.low) { // not mitigated (price hasn't closed below OB low)
          const mitigated = candles.slice(i + 2).some(c => c.close < ob.low);
          if (!mitigated) obs.push({ type: 'BULL_OB', low: parseFloat(ob.low.toFixed(4)), high: parseFloat(ob.high.toFixed(4)), bodyLow: parseFloat(Math.min(ob.open, ob.close).toFixed(4)), bodyHigh: parseFloat(Math.max(ob.open, ob.close).toFixed(4)), idx: i });
        }
      }
      // BEAR_OB: ob is bullish, next is strong bearish, price still below OB high
      if (ob.close > ob.open && next.close < next.open && next.close < ob.low) {
        if (lastClose < ob.high) { // not mitigated
          const mitigated = candles.slice(i + 2).some(c => c.close > ob.high);
          if (!mitigated) obs.push({ type: 'BEAR_OB', low: parseFloat(ob.low.toFixed(4)), high: parseFloat(ob.high.toFixed(4)), bodyLow: parseFloat(Math.min(ob.open, ob.close).toFixed(4)), bodyHigh: parseFloat(Math.max(ob.open, ob.close).toFixed(4)), idx: i });
        }
      }
    }
    return obs; // sorted nearest-first (most recent first)
  }

  // ── Fibonacci Retracement — from most recent swing high/low ──
  // Returns key fib levels for entry zone confluence
  function _da_fibonacci(candles, lookback = 50) {
    const recent = candles.slice(-lookback);
    const swingHigh = Math.max(...recent.map(c => c.high));
    const swingLow  = Math.min(...recent.map(c => c.low));
    const range = swingHigh - swingLow;
    if (range === 0) return null;
    const lastClose = candles[candles.length - 1].close;
    // CORRECTED direction logic:
    //   price > mid → uptrend retracing down → BULLISH_RETRACE (levels count DOWN from swing high)
    //   price < mid → downtrend bouncing up  → BEARISH_RETRACE (levels count UP from swing low)
    const mid = swingLow + range * 0.5;
    const direction = lastClose > mid ? 'BULLISH_RETRACE' : 'BEARISH_RETRACE';
    const fmt = v => parseFloat(v.toFixed(4));
    return {
      direction,
      swingHigh: fmt(swingHigh),
      swingLow:  fmt(swingLow),
      f236: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.236 : swingLow + range * 0.236),
      f382: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.382 : swingLow + range * 0.382),
      f500: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.500 : swingLow + range * 0.500),
      f618: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.618 : swingLow + range * 0.618),
      f786: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.786 : swingLow + range * 0.786),
    };
  }

  try {
    const coin = ((req.body.coin || 'BTC').toUpperCase().replace(/USDT$/,'').replace(/[^A-Z0-9]/g,'')).trim();
    if (!coin) return res.status(400).json({ success:false, error:'coin required' });
    const symbol = coin + 'USDT';

    // NEW: News-Risk Check — fire this off NOW, in parallel with everything
    // below. It is only *awaited* right before the AI prompt is built (with
    // a hard timeout), so it can NEVER slow down the "lightning fast"
    // report — worst case it just contributes nothing, same as before.
    // NEWS CACHE: cache per-coin for 5 minutes — same coin analyzed twice
    // within 5 min reuses the last result instead of hitting the news API again.
    const newsCacheKey = `news:${coin}`;
    const newsCached = typeof globalSettings._newsCache === 'object' && globalSettings._newsCache
      ? globalSettings._newsCache.get(newsCacheKey) : undefined;
    if (!globalSettings._newsCache) globalSettings._newsCache = new Map();
    const newsPromise = newsCached
      ? Promise.resolve(newsCached)
      : marketTools.getCryptoNews(coin).then(result => {
          if (result && result.success) {
            globalSettings._newsCache.set(newsCacheKey, result);
            setTimeout(() => globalSettings._newsCache.delete(newsCacheKey), 5 * 60 * 1000);
          }
          return result;
        }).catch(() => null);

    // Fetch all timeframes in parallel
    const [m15c,h1c,h4c,d1c,btcH4] = await Promise.all([
      // BUG FIX (Stale Entry Flaw): M15 is the ENTRY timeframe — a 5-min-old
      // cached candle here can meaningfully differ from the live market and
      // cause bad entries/slippage. Force it fresh every time. H1/H4/D1 stay
      // cached (5 min staleness on those timeframes is immaterial and caching
      // them avoids hammering Binance on every single analysis request).
      _da_klines(symbol,'15m',200,true),
      _da_klines(symbol,'1h',300),
      _da_klines(symbol,'4h',200),
      _da_klines(symbol,'1d',250),
      _da_klines('BTCUSDT','4h',50),
    ]);

    // Live price
    const price = await getLivePrice(symbol) || h1c[h1c.length-1].close;

    // Compute all indicators
    const m15closes=m15c.map(c=>c.close),h1closes=h1c.map(c=>c.close),h4closes=h4c.map(c=>c.close),d1closes=d1c.map(c=>c.close);
    const btcCloses=btcH4.map(c=>c.close);

    const m15RSI=_da_rsi(m15closes),h1RSI=_da_rsi(h1closes),h4RSI=_da_rsi(h4closes);
    const h1MACDv=_da_macd(h1closes),m15MACDv=_da_macd(m15closes);
    const h1BB=_da_bb(h1closes),h4BB=_da_bb(h4closes);
    const h1Ema20=_da_ema(h1closes,20),h1Ema50=_da_ema(h1closes,50),h1Ema200=_da_ema(h1closes,200);
    const h4Ema20=_da_ema(h4closes,20),h4Ema50=_da_ema(h4closes,50),h4Ema200=_da_ema(h4closes,200);
    const d1Ema200=_da_ema(d1closes,200);
    const btcEma20=_da_ema(btcCloses,20);

    const m15Struct=_da_structure(m15c),h1Struct=_da_structure(h1c),h4Struct=_da_structure(h4c),d1Struct=_da_structure(d1c);
    const h4FVGs=_da_fvgs(h4c),h1FVGs=_da_fvgs(h1c),m15FVGs=_da_fvgs(m15c);
    const h4SR=_da_srLevels(h4c),d1SR=_da_srLevels(d1c);
    const h4OB=_da_orderBlock(h4c),d1OB=_da_orderBlock(d1c);
    const h1Vol=_da_volRatio(h1c),m15Vol=_da_volRatio(m15c);
    const atr4h=_da_atr(h4c),atr1h=_da_atr(h1c);
    const m15Candle=m15c[m15c.length-1];
    const m15CP={pattern:_da_candlePattern(m15Candle)};
    const prevDayHigh=d1c[d1c.length-2]?.high,prevDayLow=d1c[d1c.length-2]?.low;

    // ── ADVANCED INDICATORS ──────────────────────────────────────
    // ADX — trend strength and direction
    const h4ADX = _da_adx(h4c, 14);
    const d1ADX = _da_adx(d1c, 14);
    const h1ADX = _da_adx(h1c, 14);

    // Multiple Order Blocks (up to 5 valid unmitigated OBs per TF)
    const h4OBs = _da_orderBlocks(h4c, 5);
    const d1OBs = _da_orderBlocks(d1c, 5);
    const h1OBs = _da_orderBlocks(h1c, 3);

    // Fibonacci Retracement (last 50 candles)
    const h4Fib = _da_fibonacci(h4c, 50);
    const d1Fib = _da_fibonacci(d1c, 50);

    // Open Interest — now reuses market_tools.js's getOpenInterestContext:
    // same output shape as before, but gains retry+backoff on 429/418,
    // an 8-second timeout, a 60s cache, AND — critically — shares the same
    // outbound-request semaphore as every other Binance call in the app
    // (scan, scan-smart, AI agent tools). Previously this route's ~9 raw
    // Binance fetches per request were completely uncoordinated with that
    // limiter, which is exactly the kind of thing that trips Binance's
    // rate-limit/soft-ban response under concurrent load — appearing to
    // users as random "analysis failed" errors.
    // PERF FIX: OI, Funding Rate, Long/Short Ratio, and Fear & Greed were
    // being fetched across THREE separate sequential `await` points (added
    // in different turns as features were layered in over time) —
    // `await getOpenInterestContext(...)` here, then later a standalone
    // `await getFundingRateContext(...)`, then a `Promise.all` for just
    // the last two. None of these four calls depend on each other, so
    // running them one after another was pure wasted latency (each is
    // ~200-500ms — sequentially that's up to ~1-2s added to every single
    // analysis request for no reason). Combined into one Promise.all.
    const [oiData, fundingCtx, longShortCtx, fearGreedCtx] = await Promise.all([
      marketTools.data.getOpenInterestContext(symbol, h1c).catch(() => null),
      marketTools.data.getFundingRateContext(symbol).catch(() => ({ fundingRate: null, fundingBias: 'NEUTRAL' })),
      marketTools.data.getLongShortRatio(symbol).catch(() => null),
      marketTools.data.getFearGreedIndex().catch(() => null),
    ]);
    const { fundingRate, fundingBias } = fundingCtx;

    // ── NEW: Liquidity Guard ───────────────────────────────────
    // The Market Scanner already filters for ≥$15M 24h volume / ≥100k
    // trades before a coin ever reaches the user — but Deep Analysis can
    // also be run directly on ANY typed coin, bypassing that filter. A
    // thinly-traded coin's RSI/MACD/S-R levels are far less reliable
    // (easier to manipulate, wider effective spread) — same threshold as
    // the scanner, applied here too, as a non-blocking warning only.
    let liquidityWarning = null;
    try {
      const ticker = await fetchWithTimeout(`https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=${symbol}`, { timeoutMs: 6000 }).then(r => r.json()); // BUG FIX: was a bare fetch() with no timeout
      const qVol = parseFloat(ticker?.quoteVolume);
      const tCount = parseInt(ticker?.count);
      if (Number.isFinite(qVol) && Number.isFinite(tCount) && (qVol < 15_000_000 || tCount < 100_000)) {
        liquidityWarning = { quoteVolume: qVol, tradeCount: tCount, note: `${coin} has lower liquidity (24h volume $${(qVol/1e6).toFixed(1)}M, ${tCount.toLocaleString()} trades) than the platform's normal scan threshold — levels can be less reliable and more easily moved by single large orders.` };
      }
    } catch(_) {}

    // NEW: ICT / SMC enhanced data — Liquidity Sweep, Premium/Discount,
    // Kill Zone, Fibonacci Extensions. All computed from already-fetched
    // candles so zero additional Binance calls are needed here.
    let ictData = {};
    try {
      ictData = {
        killZone: marketTools.structure.killZoneStatus(),
        premiumDiscount: {
          h4: marketTools.structure.premiumDiscountZone(h4c),
          d1: marketTools.structure.premiumDiscountZone(d1c),
        },
        liquiditySweep: {
          h4: marketTools.structure.liquiditySweep(h4c),
          h1: marketTools.structure.liquiditySweep(h1c),
        },
        fibExtensions: {
          h4: marketTools.structure.fibonacciExtensions(h4c),
          d1: marketTools.structure.fibonacciExtensions(d1c),
        },
        // NEW: Optimal Trade Entry zone (ICT's 61.8-78.6% Fib retracement
        // "best entry pocket") — checked on the entry timeframe (M15) and
        // 1H, since OTE is meant for near-term entries, not the daily swing.
        oteZone: {
          m15: marketTools.structure.getOteZoneStatus(m15c),
          h1: marketTools.structure.getOteZoneStatus(h1c),
        },
        // NEW: this batch — Breaker Blocks, Inducement, Judas Swing,
        // Power of 3, Volume Profile, VSA. All additive/free (no extra
        // API calls — computed from candles already fetched).
        breakerBlocks: { h4: marketTools.structure.findBreakerBlocks(h4c), h1: marketTools.structure.findBreakerBlocks(h1c) },
        inducement: { h1: marketTools.structure.findInducement(h1c) },
        judasSwing: marketTools.structure.findJudasSwing(m15c),
        powerOf3: marketTools.structure.powerOf3Status(m15c),
        volumeProfile: { h4: marketTools.candleReading.volumeProfile(h4c) },
        vsa: { h1: marketTools.candleReading.volumeSpreadAnalysis(h1c) },
      };
    } catch (_) { /* ICT data failure is non-fatal */ }

    const h4rsiArr  = _da_rsiArray(h4closes);
    const h1rsiArr  = _da_rsiArray(h1closes);
    const m15rsiArr = _da_rsiArray(m15closes);
    const h4Div=_da_rsiDiv(h4c.slice(-20),h4rsiArr.slice(-20));
    const h1Div=_da_rsiDiv(h1c.slice(-20),h1rsiArr.slice(-20));
    const m15Div=_da_rsiDiv(m15c.slice(-20),m15rsiArr.slice(-20));

    // BTC trend
    const btcPrice=btcH4[btcH4.length-1].close;
    const btcEma20Last=btcEma20[btcEma20.length-1];
    const btcGapPct=Math.abs(btcPrice-btcEma20Last)/btcEma20Last*100;
    const btcStrength=btcGapPct>1.5?'STRONG_':'';
    const btcTrend=btcPrice>btcEma20Last?btcStrength+'BULL':btcStrength+'BEAR';

    // Funding rate, Long/Short Ratio, Fear & Greed Index — already fetched
    // above in the combined Promise.all with OI (see PERF FIX comment).

    // Build raw data object
    const rawData = {
      price, btcTrend, fundingRate, fundingBias,
      longShort: longShortCtx, fearGreed: fearGreedCtx, // NEW
      m15RSI, h1RSI, h4RSI,
      h4Div, h1Div, m15Div,
      h1MACD:h1MACDv, m15MACD:m15MACDv,
      h4Struct, h1Struct, m15Struct, d1Struct,
      h1Ema20:h1Ema20[h1Ema20.length-1], h1Ema50:h1Ema50[h1Ema50.length-1], h1Ema200:h1Ema200[h1Ema200.length-1],
      h4Ema20:h4Ema20[h4Ema20.length-1], h4Ema50:h4Ema50[h4Ema50.length-1], h4Ema200:h4Ema200[h4Ema200.length-1],
      d1Ema200:d1Ema200[d1Ema200.length-1],
      h1BB, h4BB,
      h4SR, d1SR,
      h4FVGs, h1FVGs, m15FVGs,
      h4OB, d1OB,
      h1Vol, m15Vol,
      atr4h, atr1h,
      m15Candle:m15CP,
      prevDayHigh, prevDayLow,
      // Advanced indicators
      h4ADX, d1ADX, h1ADX,
      h4OBs, d1OBs, h1OBs,
      h4Fib, d1Fib,
      oiData,
      // Entry/SL/TP placeholders (filled by AI)
      entryHigh: null, entryLow: null, sl: null, tp1: null, tp2: null, tp3: null,
    };

    // ── M15 + H1 Early Warning System ────────────────────────────
    // Detects early reversal signals BEFORE H4 confirms
    const earlyWarnings = [];

    // 1. M15 RSI > 70 while H4 still bullish (overextension warning)
    if (m15RSI > 70 && h4RSI < 70 && h4Struct === 'BOS_BULLISH') {
      earlyWarnings.push('M15 RSI overbought (' + m15RSI + ') while H4 still bullish — possible short-term top');
    }
    if (m15RSI < 30 && h4RSI > 30 && h4Struct === 'BOS_BEARISH') {
      earlyWarnings.push('M15 RSI oversold (' + m15RSI + ') while H4 still bearish — possible short-term bounce');
    }

    // 2. M15 bearish divergence while H1 structure bullish (early flip signal)
    if (m15Div === 'BEARISH_DIV' && h1Struct === 'BOS_BULLISH') {
      earlyWarnings.push('M15 bearish divergence forming against H1 bullish structure — watch for H1 CHoCH');
    }
    if (m15Div === 'BULLISH_DIV' && h1Struct === 'BOS_BEARISH') {
      earlyWarnings.push('M15 bullish divergence forming against H1 bearish structure — possible H1 reversal incoming');
    }

    // 3. M15 MACD cross against H4 trend
    if (m15MACDv.histogram < 0 && m15MACDv.prevHistogram > 0 && h4Struct === 'BOS_BULLISH') {
      earlyWarnings.push('M15 MACD just crossed bearish — early warning, H4 still bullish');
    }
    if (m15MACDv.histogram > 0 && m15MACDv.prevHistogram < 0 && h4Struct === 'BOS_BEARISH') {
      earlyWarnings.push('M15 MACD just crossed bullish — early reversal signal, H4 still bearish');
    }

    // 4. Volume spike against trend
    if (m15Vol.spike && m15Struct === 'BOS_BEARISH' && h4Struct === 'BOS_BULLISH') {
      earlyWarnings.push('Volume spike (' + m15Vol.ratio + 'x) on M15 bearish move — possible distribution');
    }

    // ── Thesis Tracking — compare with previous analysis ────────
    const uid = req.user?.uid || req.uid || 'anon'; // BUG FIX: verifyToken sets req.user.uid not req.uid
    const thesisKey = uid + ':' + coin;
    const prevThesis = thesisState.get(thesisKey);

    let thesisStatus = 'NEW';
    let thesisContext = '';

    if (prevThesis && prevThesis.ts && (Date.now() - prevThesis.ts < 6 * 60 * 60 * 1000)) {
      const prevBias   = prevThesis.bias;
      const prevD1     = prevThesis.d1Struct;
      const prevH4     = prevThesis.h4Struct;
      const d1Match    = prevD1 === d1Struct;
      const h4Match    = prevH4 === h4Struct;

      // FIX: Determine thesisStatus from STRUCTURE ONLY here (analysis not available yet)
      // Cannot reference analysis.overallBias before groq call — was causing ReferenceError
      if (d1Match && h4Match) {
        thesisStatus = 'CONFIRMED';
      } else if (d1Match && !h4Match) {
        thesisStatus = 'RETRACEMENT';         // H4 changed, D1 still intact
      } else if (!d1Match && h4Match) {
        thesisStatus = 'WEAKENING';           // D1 changed, uncertain
      } else {
        thesisStatus = 'INVALIDATED';         // both flipped — real reversal
      }

      thesisContext = `
THESIS CONTEXT (CRITICAL — read before giving direction):
Previous analysis bias: ${prevBias}
Previous D1 structure:  ${prevD1}
Previous H4 structure:  ${prevH4}
Current D1 structure:   ${d1Struct}
Current H4 structure:   ${h4Struct}
Thesis status:          ${thesisStatus}

Rules you MUST follow:
- If CONFIRMED or RETRACEMENT: overallBias must MATCH previous bias (${prevBias}) unless score >= 8 against it
- If RETRACEMENT: explain M15/H1 is normal pullback, original thesis valid, mention 38.2/50/61.8% fib levels
- If WEAKENING: set overallBias to NEUTRAL, warn user
- If INVALIDATED: clearly state reversal confirmed with structure evidence, then give new direction
- If confluenceScore < ${CONFLUENCE_THRESHOLD}: set overallBias to NEUTRAL regardless`;
    } else {
      thesisContext = `THESIS CONTEXT: First analysis for this coin. Set thesis fresh.
Rule: If confluenceScore < ${CONFLUENCE_THRESHOLD}, set overallBias to NEUTRAL.`;
    }

    // ── NEW: News-Risk Check — resolve the parallel fetch started above ──
    // Hard 4s timeout: news is a bonus signal, never a reason to slow down
    // or break the report. If it's not ready in time (or fails entirely),
    // the report proceeds exactly as it did before this feature existed.
    let newsContext = '';
    const newsRiskFlag = { checked: false, hasNews: false, headlines: [] };
    try {
      const newsResult = await Promise.race([
        newsPromise,
        new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
      // Only treat this as genuine COIN-SPECIFIC risk context when the
      // provider actually matched this coin by name — 'rss-general' means
      // no ${coin}-specific headlines existed, just generic market news,
      // which would be misleading to present as "news about this coin".
      const isCoinSpecific = newsResult && ['cryptocompare', 'cryptopanic', 'rss-filtered'].includes(newsResult.provider);
      if (isCoinSpecific && Array.isArray(newsResult.articles) && newsResult.articles.length) {
        newsRiskFlag.checked = true;
        newsRiskFlag.hasNews = true;
        newsRiskFlag.headlines = newsResult.articles.slice(0, 5).map(a => ({ title: a.title, source: a.source, url: a.url }));
        newsContext = `\n\nRECENT NEWS for ${coin} (last ${newsRiskFlag.headlines.length} headlines — factor this into your summary and keyRisk; if it conflicts with the technical bias, say so explicitly and treat it as a reason to lower confidence/grade, never ignore it just because the chart looks clean):\n` +
          newsRiskFlag.headlines.map((h, i) => `${i + 1}. ${h.title} (${h.source})`).join('\n');
      } else {
        newsRiskFlag.checked = !!newsResult; // attempted and resolved, just nothing coin-specific found
      }
    } catch (_) {
      // best-effort only — a news failure must never break the report
    }

    const liquidityContext = liquidityWarning
      ? `\n\nLIQUIDITY WARNING: ${liquidityWarning.note} Mention this briefly in keyRisk, and do not assign Grade S to a low-liquidity coin no matter how clean the technicals look.`
      : '';

    // NEW: ICT context — Liquidity Sweep, Premium/Discount, Kill Zone, Fib Extensions
    const ictLines = [];
    const pd4h = ictData.premiumDiscount?.h4;
    const pdd1 = ictData.premiumDiscount?.d1;
    if (pd4h) ictLines.push(`PREMIUM/DISCOUNT (4H): ${pd4h.bias}`);
    if (pdd1) ictLines.push(`PREMIUM/DISCOUNT (D1): ${pdd1.bias}`);
    const ls4h = ictData.liquiditySweep?.h4;
    const ls1h = ictData.liquiditySweep?.h1;
    if (ls4h?.recentSweep) ictLines.push(`LIQUIDITY SWEEP (4H): ${ls4h.recentSweep.type} at ${ls4h.recentSweep.level} — ${ls4h.recentSweep.implication}`);
    if (ls1h?.recentSweep) ictLines.push(`LIQUIDITY SWEEP (1H): ${ls1h.recentSweep.type} at ${ls1h.recentSweep.level} — ${ls1h.recentSweep.implication}`);
    if (ls4h?.buySideLiquidity?.length) ictLines.push(`BUY-SIDE LIQUIDITY (4H equal highs): ${ls4h.buySideLiquidity.join(', ')}`);
    if (ls4h?.sellSideLiquidity?.length) ictLines.push(`SELL-SIDE LIQUIDITY (4H equal lows): ${ls4h.sellSideLiquidity.join(', ')}`);
    const fe4h = ictData.fibExtensions?.h4;
    if (fe4h) ictLines.push(`FIB EXTENSIONS (4H, ${fe4h.direction}): 127.2%=${fe4h.e1272}  161.8%=${fe4h.e1618}  261.8%=${fe4h.e2618} — USE THESE as preferred TP targets over arbitrary price levels`);

    // NEW: Liquidity-aware SL guidance. A raw "1.5×ATR" stop is a common
    // enough formula that many traders/algos end up with stops clustered
    // at similar price levels — exactly what smart money sweeps before
    // reversing into the real move ("stop hunt"). Sell-side liquidity
    // (equal lows) is where LONG stops cluster; buy-side liquidity (equal
    // highs) is where SHORT stops cluster. If one of those sits BEYOND
    // where the plain ATR formula would place the stop, push the stop
    // past it instead — a stop-hunt wick into that pool has somewhere to
    // reverse from before it also takes out this trade.
    const nearestSellLiquidityBelow = (ls4h?.sellSideLiquidity || []).filter(p => p < price).sort((a,b) => b - a)[0];
    const nearestBuyLiquidityAbove = (ls4h?.buySideLiquidity || []).filter(p => p > price).sort((a,b) => a - b)[0];
    if (nearestSellLiquidityBelow) ictLines.push(`NEAREST SELL-SIDE LIQUIDITY POOL BELOW PRICE: ${nearestSellLiquidityBelow} — if this is closer than the ATR-based LONG SL, consider placing SL just below this pool instead (stop-hunt wicks often reverse right after sweeping it).`);
    if (nearestBuyLiquidityAbove) ictLines.push(`NEAREST BUY-SIDE LIQUIDITY POOL ABOVE PRICE: ${nearestBuyLiquidityAbove} — if this is closer than the ATR-based SHORT SL, consider placing SL just above this pool instead.`);

    // NEW: Breaker Blocks, Inducement, Judas Swing, Power of 3, Volume
    // Profile, VSA — all free (candles already fetched), all additive to
    // the existing ICT/SMC framework.
    const ote15 = ictData.oteZone?.m15;
    const ote1h = ictData.oteZone?.h1;
    if (ote15?.inZone) ictLines.push(`OPTIMAL TRADE ENTRY (M15): price IS INSIDE the OTE zone (${ote15.zoneLow}-${ote15.zoneHigh}, ${ote15.direction}) — ICT's highest-probability entry pocket on the entry timeframe.`);
    if (ote1h?.inZone) ictLines.push(`OPTIMAL TRADE ENTRY (1H): price IS INSIDE the OTE zone (${ote1h.zoneLow}-${ote1h.zoneHigh}, ${ote1h.direction}).`);
    const ictContext = ictLines.length ? '\n\nICT/SMC ADVANCED DATA:\n' + ictLines.join('\n')
      + '\n(ICT RULES: Never take a LONG in PREMIUM zone or SHORT in DISCOUNT zone unless there is a confirmed Liquidity Sweep in that direction. Fibonacci Extensions are the preferred TP targets — use them over arbitrary levels. A Liquidity Sweep on the entry timeframe adds +1 to confluenceScore and is a high-quality trigger. Price being INSIDE the OTE zone on M15 or 1H adds +1 to confluenceScore — it is ICT\'s preferred entry pocket, not just another Fib level.)' : '';

    // ── NEW: Market Memory — real observed history, not a live snapshot ──
    // getRecentContext() reads snapshots collected by the 24/7 background
    // collector (market_memory.js) over the last 7 days for this exact
    // symbol. If the collector hasn't been running long enough yet (or is
    // disabled), this simply returns available:false and contributes
    // nothing — same behavior as before this feature existed.
    const memoryContext = marketMemory.getRecentContext(symbol, 7);
    const marketMemoryPromptBlock = memoryContext.available ? '\n\n' + memoryContext.promptLine : '';

    // ── NEW: Liquidation Clusters — real forced-closure history, only
    // available if the admin has turned on liquidation tracking (opt-in,
    // continuous WebSocket) and it's been running long enough to collect
    // something for this symbol. Same graceful-degrade pattern as market
    // memory above: contributes nothing if unavailable.
    const liqClusters = marketMemory.getLiquidationClusters(symbol, 24, price);
    const liqPromptBlock = (liqClusters.available && liqClusters.clusters.length)
      ? '\n\nLIQUIDATION CLUSTERS (last 24h, real forced-closure data — where a meaningful concentration of stop-outs already happened):\n'
        + liqClusters.clusters.map(c => `- $${c.totalUsd.toLocaleString()} liquidated near $${c.price} (${c.side} current price, ${c.eventCount} events)`).join('\n')
        + '\n(These levels can act as magnets — price is sometimes drawn back to sweep resting liquidity near them — or as reaction zones after a large one-sided liquidation cascade already happened. Consider a nearby cluster as a plausible TP target or as extra caution before placing a SL exactly at/before one, since the cluster represents where a wave of forced closures already occurred, not necessarily where the NEXT one will.)'
      : '';

    // ── AI Analysis — MULTI-PROVIDER with per-provider ON/OFF toggles ──
    // Each provider (Gemini / Cerebras / Groq) can be independently
    // enabled or disabled from Admin Panel → AI Settings. Whichever are
    // ON and have a key configured get tried in that priority order —
    // Gemini first (best free TPM ceiling), then Cerebras, then Groq
    // last (off by default, per explicit request, but can be switched
    // back on any time). If the first enabled provider fails for ANY
    // reason (rate limit, deprecated model, timeout, outage), the next
    // enabled one is tried automatically before the request fails.
    const geminiEnabled   = globalSettings.gemini_enabled   !== false; // default ON
    const cerebrasEnabled = globalSettings.cerebras_enabled !== false; // default ON
    const groqEnabled     = globalSettings.groq_enabled     === true;  // default OFF

    const dbGeminiKey = geminiEnabled ? await getEffectiveGeminiApiKey() : '';
    const GEMINI_API_KEY = (dbGeminiKey && dbGeminiKey.trim()) ? dbGeminiKey.trim() : process.env.GEMINI_API_KEY;
    const GEMINI_MODEL   = (globalSettings.gemini_model || 'gemini-2.5-flash').trim();

    const cerebrasKey = cerebrasEnabled ? ((globalSettings.cerebras_api_key || '').trim() || process.env.CEREBRAS_API_KEY) : '';

    const dbGroqKey = groqEnabled ? await getEffectiveGroqApiKey() : '';
    const GROQ_API_KEY = (dbGroqKey && dbGroqKey.trim()) ? dbGroqKey.trim() : process.env.GROQ_API_KEY;
    const GROQ_MODEL   = (globalSettings.groq_model || 'openai/gpt-oss-120b').trim();

    const AI_MAX_TOKENS  = parseInt(globalSettings.gemini_max_tokens)  || 2000;
    const _tmpT = parseFloat(globalSettings.gemini_temperature);
    const AI_TEMPERATURE = Number.isFinite(_tmpT) ? _tmpT : 0; // FIX: parseFloat(undefined) is NaN, and `?? 0` never catches NaN

    const anyProviderReady = (geminiEnabled && GEMINI_API_KEY) || (cerebrasEnabled && cerebrasKey) || (groqEnabled && GROQ_API_KEY);
    if (!anyProviderReady) {
      return res.status(500).json({ success:false, error:'No AI provider is both enabled AND has a key configured. Go to Admin Panel → AI Settings and turn on at least one provider (Gemini/Cerebras/Groq) with a valid key.' });
    }

    const earlyWarnText = earlyWarnings.length ? '\nEARLY WARNINGS (M15/H1 signals):\n' + earlyWarnings.map((w,i) => (i+1)+'. '+w).join('\n') : '';
    // NEW: VWAP (session-reset daily) on the 1H timeframe — a genuinely
    // leading/real-time signal (today's actual volume-weighted average
    // transaction price), not derived from a lagging moving average.
    const vwapH1 = marketTools.indicators.vwapWithBands(h1c);

    // ══════════════════════════════════════════════════════════════
    // NEW: Deterministic (code-computed) confluence score — a SECOND,
    // independent opinion alongside the AI's own self-reported
    // confluenceScore. Previously the AI's number was trusted outright
    // with no cross-check: nothing verified that an LLM-claimed "8/10"
    // actually matched the raw indicator values it was given. This
    // function sums points from the same technicals already computed
    // above (EMA stack, structure, ADX, MACD, RSI, volume, OI, funding,
    // BTC trend, ICT confluences) — no extra API calls, everything is
    // already in memory. It is later compared against the AI's score;
    // large disagreement is surfaced to the user rather than hidden.
    function computeDeterministicScore(dir) {
      const isLong = dir === 'LONG';
      let score = 0;
      const notes = [];
      const lastOf = (arr) => (arr && arr.length ? arr[arr.length-1] : null);

      // 1) Multi-TF EMA stack alignment (up to 2 pts). EMAs without enough history are EXCLUDED (not counted as misaligned).
      const emaRefs = [lastOf(h1Ema20), lastOf(h1Ema50), lastOf(h1Ema200), lastOf(h4Ema20), lastOf(h4Ema50), lastOf(d1Ema200)].filter(v => v != null);
      const emaAligned = emaRefs.filter(v => isLong ? price > v : price < v).length;
      if (emaRefs.length) score += (emaAligned / emaRefs.length) * 2;
      notes.push(`EMA stack: ${emaAligned}/${emaRefs.length} aligned`);

      // 2) Market structure (H4 + D1 BOS/CHoCH), up to 2 pts
      const structMatch = s => isLong ? (s || '').includes('BULLISH') : (s || '').includes('BEARISH');
      const structAgainst = s => isLong ? (s || '').includes('BEARISH') : (s || '').includes('BULLISH');
      let structPts = 0;
      if (structMatch(h4Struct)) structPts += 1; else if (structAgainst(h4Struct)) structPts -= 0.5;
      if (structMatch(d1Struct)) structPts += 1; else if (structAgainst(d1Struct)) structPts -= 0.5;
      score += Math.max(0, structPts);
      notes.push(`Structure: H4=${h4Struct} D1=${d1Struct}`);

      // 3) ADX trend strength + direction (up to 1 pt)
      const adxDirOk = isLong ? h4ADX.trend === 'TRENDING_BULL' : h4ADX.trend === 'TRENDING_BEAR';
      if (adxDirOk) score += (h4ADX.strength === 'VERY_STRONG' || h4ADX.strength === 'STRONG') ? 1 : 0.6;
      notes.push(`ADX H4: ${h4ADX.adx} (${h4ADX.trend}/${h4ADX.strength})`);

      // 4) MACD H1 (up to 1 pt)
      if ((isLong && h1MACDv.histogram > 0) || (!isLong && h1MACDv.histogram < 0)) score += 1;

      // 5) RSI — room to run, not already exhausted (up to 0.5 pt)
      const rsiOk = isLong ? (h4RSI > 40 && h4RSI < 75) : (h4RSI < 60 && h4RSI > 25);
      if (rsiOk) score += 0.5;

      // 6) Volume confirmation (up to 0.5 pt)
      if (h1Vol && h1Vol.ratio > 1.2) score += 0.5;

      // 7) Open Interest signal (up to 1 pt)
      if (oiData) {
        const wantSignal = isLong ? 'BULLISH_CONTINUATION' : 'BEARISH_CONTINUATION';
        if (oiData.signal === wantSignal) score += 1;
        else if (oiData.signal === 'SHORT_SQUEEZE' && isLong) score += 0.5;
        else if (oiData.signal === 'LONG_LIQUIDATION' && !isLong) score += 0.5;
      }

      // 8) Funding — PENALTY ONLY when crowded on the trade's side (no free bonus for "not crowded")
      const crowded = (isLong && fundingBias === 'LONGS_PAYING') || (!isLong && fundingBias === 'SHORTS_PAYING');
      if (crowded) { score -= 0.5; notes.push(`Funding crowded ${fundingBias} — contrarian risk (-0.5)`); }

      // 9) BTC trend alignment (+0.5 aligned / -0.5 against). Skipped for BTC itself (no free credit).
      if (coin !== 'BTC' && btcCloses.length && btcEma20.length) {
        const btcUp = btcCloses[btcCloses.length-1] > btcEma20[btcEma20.length-1];
        score += ((isLong && btcUp) || (!isLong && !btcUp)) ? 0.5 : -0.5;
      }

      // 10) ICT core confluences only (up to 1.5 pts): sweep, premium/discount, OTE.
      //     Kill-zone timing and the experimental ICT extras are NOT scored (unvalidated / always-on noise).
      let ictPts = 0;
      const oteHit = ictData?.oteZone?.m15?.inZone || ictData?.oteZone?.h1?.inZone;
      if (oteHit) ictPts += 0.5;
      const sweep4h = ictData?.liquiditySweep?.h4?.recentSweep;
      if (sweep4h && ((isLong && sweep4h.type === 'SELL_SIDE_SWEPT') || (!isLong && sweep4h.type === 'BUY_SIDE_SWEPT'))) ictPts += 0.5;
      const pdZone = ictData?.premiumDiscount?.h4?.zone;
      if ((isLong && pdZone === 'DISCOUNT') || (!isLong && pdZone === 'PREMIUM')) ictPts += 0.5;
      score += ictPts;
      notes.push(`ICT core: ${ictPts}/1.5`);

      return { score: Math.max(0, Math.min(10, Math.round(score * 10) / 10)), notes };
    }

    const prompt = `You are a professional crypto futures trader who provides institutional-grade signals. Analyze ${coin}/USDT and respond ONLY with valid JSON.


${thesisContext}${earlyWarnText}${newsContext}${liquidityContext}${ictContext}${marketMemoryPromptBlock}

MARKET DATA:
- Price: $${price}
- BTC Trend (4H EMA20): ${btcTrend}
- Funding: ${fundingRate!=null?fundingRate.toFixed(4)+'%':'-'} (${fundingBias})
- VWAP (1H, session): ${vwapH1.current ? '$'+vwapH1.current.vwap+' — price is '+vwapH1.current.positionLabel.replace(/_/g,' ') : 'N/A'}
- RSI: 15m=${m15RSI} | 1H=${h1RSI} | 4H=${h4RSI}
- RSI Div: 4H=${h4Div} | 1H=${h1Div} | 15m=${m15Div}
- MACD 1H: hist=${h1MACDv.histogram} (prev=${h1MACDv.prevHistogram})
- MACD 15m: hist=${m15MACDv.histogram}
- Structure: D1=${d1Struct} | 4H=${h4Struct} | 1H=${h1Struct} | 15m=${m15Struct}
- EMA 1H: 20=$${h1Ema20[h1Ema20.length-1]?.toFixed(4)} 50=$${h1Ema50[h1Ema50.length-1]?.toFixed(4)} 200=${h1Ema200.length ? '$'+h1Ema200[h1Ema200.length-1].toFixed(4) : 'N/A'}
- EMA 4H: 20=$${h4Ema20[h4Ema20.length-1]?.toFixed(4)} 50=$${h4Ema50[h4Ema50.length-1]?.toFixed(4)}
- BB 1H: upper=$${h1BB.upper} lower=$${h1BB.lower} mid=$${h1BB.middle}
- S/R 4H: ${h4SR.join(',')}
- S/R 1D: ${d1SR.join(',')}
- FVG 4H (unmitigated): ${h4FVGs.map(f=>f.type+' $'+f.low+'-$'+f.high).join(' | ')||'none'}
- FVG 1H (unmitigated): ${h1FVGs.map(f=>f.type+' $'+f.low+'-$'+f.high).join(' | ')||'none'}
- OB 4H: ${h4OB?h4OB.type+' $'+h4OB.low+'-$'+h4OB.high:'none'}
- OB 1D: ${d1OB?d1OB.type+' $'+d1OB.low+'-$'+d1OB.high:'none'}
- Vol spike 1H: ${h1Vol.spike?'YES':'NO'} (${h1Vol.ratio}x)
- Candle 15m: ${m15CP.pattern}
- ATR 4H: ${atr4h} | ATR 1H: ${atr1h}
- Prev Day H/L: $${prevDayHigh?.toFixed(4)} / $${prevDayLow?.toFixed(4)}
- ADX D1: ${d1ADX.adx} (${d1ADX.strength}) +DI=${d1ADX.plusDI} -DI=${d1ADX.minusDI} → ${d1ADX.trend}
- ADX 4H: ${h4ADX.adx} (${h4ADX.strength}) +DI=${h4ADX.plusDI} -DI=${h4ADX.minusDI} → ${h4ADX.trend}
- ADX 1H: ${h1ADX.adx} (${h1ADX.strength}) +DI=${h1ADX.plusDI} -DI=${h1ADX.minusDI} → ${h1ADX.trend}
- ORDER BLOCKS 4H (${h4OBs.length} unmitigated): ${h4OBs.map(o=>o.type+' $'+o.bodyLow+'-$'+o.bodyHigh).join(' | ')||'none'}
- ORDER BLOCKS D1 (${d1OBs.length} unmitigated): ${d1OBs.map(o=>o.type+' $'+o.bodyLow+'-$'+o.bodyHigh).join(' | ')||'none'}
- ORDER BLOCKS 1H (${h1OBs.length} unmitigated): ${h1OBs.map(o=>o.type+' $'+o.bodyLow+'-$'+o.bodyHigh).join(' | ')||'none'}
- FIBONACCI 4H: ${h4Fib?'SwH=$'+h4Fib.swingHigh+' SwL=$'+h4Fib.swingLow+' | 38.2=$'+h4Fib.f382+' 50=$'+h4Fib.f500+' 61.8=$'+h4Fib.f618:'N/A'}
- FIBONACCI D1: ${d1Fib?'SwH=$'+d1Fib.swingHigh+' SwL=$'+d1Fib.swingLow+' | 38.2=$'+d1Fib.f382+' 50=$'+d1Fib.f500+' 61.8=$'+d1Fib.f618:'N/A'}
- OPEN INTEREST: ${oiData?'OI='+oiData.current.toFixed(0)+' Trend='+oiData.trend+' Signal='+oiData.signal:'N/A'}

═══ MANDATORY ENTRY QUALITY RULES (follow these exactly — this determines signal quality) ═══

RULE 1 — ENTRY ZONE (must be at CONFLUENCE of ≥2 factors):
  Priority order: D1 OB > 4H OB > 4H FVG > Fib 61.8% > 1H OB > 1H FVG > EMA 4H 20/50 > 4H S/R
  - LONG: nearest BULLISH OB/FVG/Fib below price — check h4OBs, d1OBs for BULL_OB types
  - SHORT: nearest BEARISH OB/FVG/Fib above price — check h4OBs, d1OBs for BEAR_OB types
  - Fibonacci 61.8% is HIGH-PRIORITY confluence — if price near h4Fib.f618 or d1Fib.f618, use it as entry zone edge
  - entryHigh = top of confluence zone, entryLow = bottom
  - If no zone: use price ±(0.5×ATR 1H): entryHigh=$${(price+atr1h*0.5).toFixed(4)} entryLow=$${(price-atr1h*0.5).toFixed(4)}

RULE 2 — STOP LOSS (ATR-based, must clear key S/R, liquidity-aware):
  - ATR 4H = ${atr4h} | ATR 1H = ${atr1h}
  - LONG SL: place 1.5×ATR4H BELOW entryLow → approximately $${(price - atr4h*1.5).toFixed(4)}
  - SHORT SL: place 1.5×ATR4H ABOVE entryHigh → approximately $${(price + atr4h*1.5).toFixed(4)}
  - SL MUST be below/above a significant S/R level (not arbitrary) — check 4H S/R: ${h4SR.join(', ')}
  - STOP HUNT AWARENESS: if a sell-side/buy-side liquidity pool (see ICT/SMC DATA above) sits between the entry and the plain ATR-based SL, that pool is where retail stops are clustered and where a stop-hunt wick is likely to reverse FROM. Prefer placing the SL just beyond that pool (with a small buffer) over the raw ATR distance — this avoids the stop sitting exactly where the sweep is heading.
  - Minimum SL distance: 1×ATR4H = $${atr4h} from entry

RULE 3 — TAKE PROFITS (minimum R:R ratios — calculate R = |entry - sl|):
  - TP1 MINIMUM: entry ± 1.5R (1.5:1 R:R) — use nearest resistance/support from ${h4SR.join(', ')}
  - TP2 MINIMUM: entry ± 2.5R (2.5:1 R:R) — use next major resistance/support
  - TP3 MINIMUM: entry ± 4.0R (4:1 R:R) — use 1D S/R or prev swing high/low: ${d1SR.join(', ')}
  - TPs must land ON key S/R levels — never at arbitrary prices

RULE 4 — RSI FILTER (hard rules):
  - DO NOT give LONG direction if 4H RSI > 65 (currently ${h4RSI})
  - DO NOT give SHORT direction if 4H RSI < 35 (currently ${h4RSI})
  - If RSI violates filter: set overallBias=NEUTRAL, but level5.direction MUST still be LONG or SHORT (best guess direction for monitoring — user will re-analyze before entering)

RULE 5 — CONFLUENCE MINIMUM:
  - confluenceScore (0-10) MUST reflect ALL available data:
    +1 D1 structure aligned  |  +1 4H structure aligned  |  +1 H1 structure aligned
    +1 RSI not extreme + confirms direction  |  +1 MACD cross/histogram confirms
    +1 OB confluence (price near valid OB)  |  +1 FVG confluence
    +1 Fibonacci 61.8% confluence  |  +1 ADX > 25 (trending, not ranging)
    +1 OI signal confirms direction (BULLISH_CONTINUATION or SHORT_SQUEEZE for LONG, etc.)
    +1 VWAP confirms (price above VWAP + LONG bias, or price below VWAP + SHORT bias — trading with the session's real average)
  - ADX RULE: if h4ADX.adx < 20 (RANGING), reduce score by 1 — range-bound markets have low follow-through
  - MULTI-TIMEFRAME RANGING RULE: if D1, 4H, AND 1H ADX are ALL below 20 (no strong trend on ANY timeframe), reduce score by an ADDITIONAL 1 — this is a genuinely choppy market where structure signals (BOS/CHoCH) are more likely to be noise/whipsaw rather than a real directional shift, regardless of which direction they point.
  - OI RULE: if oiData.signal is LONG_LIQUIDATION and bias=LONG, reduce score by 1
  - VWAP EXTENSION RULE: if price is EXTENDED_ABOVE or EXTENDED_BELOW VWAP (beyond the 2nd deviation band), treat a NEW entry in that same direction with caution — mention mean-reversion risk in keyRisk.
  - If score < ${CONFLUENCE_THRESHOLD}: set overallBias=NEUTRAL, still provide valid numeric levels

Respond with ONLY this JSON (no markdown, no explanation):
{
  "grade": "S|A|B|C",
  "confluenceScore": 0-10,
  "overallBias": "LONG|SHORT|NEUTRAL",
  "summary": "2-3 sentence analysis",
  "warning": "risk warning or null",
  "level5": {
    "direction": "LONG|SHORT (NEVER NEUTRAL — always give best directional guess)",
    "entryZone": "$X.XX – $X.XX",
    "stopLoss": "$X.XX",
    "invalidationLevel": "$X.XX",
    "tp1": "$X.XX",
    "tp2": "$X.XX",
    "tp3": "$X.XX",
    "leverage": "5x–10x",
    "positionSize": "1–2% of capital",
    "tradeManagement": "text describing TP1 partial close 30%, move SL to break-even (with ATR buffer), then trail the remaining 70% toward TP2",
    "reEntry": "text",
    "riskNote": "ATR-based SL distance and R:R ratios confirmation",
    "entryHigh": number,
    "entryLow": number,
    "sl": number,
    "tp1val": number,
    "tp2val": number,
    "tp3val": number
  }
}`;

    // ── RELIABILITY UPGRADE: AI call + JSON parse, with repair + 1 retry ──
    // Root cause of most "analysis failed" errors reported in production:
    // the model occasionally (a) truncates JSON when it runs long, (b) adds
    // a stray sentence before/after the JSON block despite instructions, or
    // (c) the API call itself times out/errors transiently. Previously ANY
    // of these caused an immediate hard failure and the user had to redo
    // the whole request (re-burning the ~9 Binance calls above). Now we:
    //   1. Try to parse the raw response.
    //   2. If that fails, try to extract the substring between the first
    //      '{' and the last '}' — recovers the common "extra prose around
    //      valid JSON" case without needing another API call.
    //   3. If that STILL fails (truly truncated/broken JSON), make exactly
    //      ONE retry call with an explicit "reply with ONLY the JSON
    //      object, nothing else" reminder appended.
    //   4. Only after all of that fails do we surface an error to the user.
    // Model-deprecation auto-retry: if the configured Gemini model gets
    // removed/deprecated (exactly what happened to Groq's
    // llama-3.3-70b-versatile), auto-retry once with a second, separately
    // configured Gemini model instead of failing every request outright.
    const GEMINI_SAFE_FALLBACK_MODEL = 'gemini-2.5-flash-lite';
    const GROQ_SAFE_FALLBACK_MODEL = 'openai/gpt-oss-120b';

    async function callGeminiOnce(promptText, model) {
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 60000); // 60s — inference can be slow under load
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
        // BUG FIX: Gemini 3.x (and 2.5) are "thinking" models by default —
        // they can spend a chunk of the token budget on internal reasoning
        // before writing the actual answer, and that reasoning shows up as
        // separate "thought" parts in content.parts BEFORE the real answer
        // part. This is exactly why gemini-3-flash-preview kept returning
        // "invalid response (expected JSON object)": the old code below
        // only ever read parts[0].text, which for a thinking model is
        // often the thought summary (or empty), not the JSON. Two fixes:
        //  1. thinkingConfig turned down to the minimum for each model
        //     family, so the token budget goes to the actual JSON answer
        //     instead of reasoning text we never use anyway.
        //  2. Text extraction now concatenates every non-thought part
        //     instead of blindly trusting parts[0].
        const thinkingConfig = model.startsWith('gemini-3')
          ? { thinkingLevel: 'low' }   // Gemini 3.x family uses thinkingLevel (low/medium/high)
          : { thinkingBudget: 0 };      // Gemini 2.5 family uses a numeric token budget — 0 disables it
        const r = await fetch(url, {
          method: 'POST',
          signal: ctrl.signal,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ parts: [{ text: promptText }] }],
            generationConfig: {
              maxOutputTokens: AI_MAX_TOKENS,
              temperature: AI_TEMPERATURE,
              responseMimeType: 'application/json', // Gemini-native JSON mode — more reliable than prompt-only instructions
              thinkingConfig,
            },
          }),
        });
        if (!r.ok) {
          const errText = await r.text();
          const err = new Error(`Gemini API error: ${r.status} — ${errText.slice(0, 200)}`);
          err.status = r.status;
          err.body = errText;
          throw err;
        }
        const data = await r.json();
        const parts = data.candidates?.[0]?.content?.parts || [];
        // BUG FIX: concatenate every non-thought part instead of trusting
        // parts[0] — see the comment above thinkingConfig for why.
        const text = parts.filter(p => !p.thought && p.text).map(p => p.text).join('');
        if (!text) {
          const finishReason = data.candidates?.[0]?.finishReason;
          // Common case worth naming explicitly: MAX_TOKENS means the model
          // ran out of budget (often mid-thought on a thinking model)
          // before writing any real answer — surfaced clearly instead of
          // a generic "empty response" the caller can't act on.
          throw new Error(`Gemini returned no usable text (finishReason: ${finishReason || 'unknown'})`);
        }
        return text;
      } catch (fetchErr) {
        if (fetchErr.name === 'AbortError') throw new Error('Gemini AI timed out (>60s) — server is overloaded. Please try again in a moment.');
        throw fetchErr;
      } finally {
        clearTimeout(timeout);
      }
    }

    async function callCerebrasOnce(promptText) {
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 60000);
      try {
        const r = await fetch('https://api.cerebras.ai/v1/chat/completions', {
          method: 'POST',
          signal: ctrl.signal,
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cerebrasKey },
          body: JSON.stringify({
            model: 'gpt-oss-120b',
            max_tokens: AI_MAX_TOKENS,
            temperature: AI_TEMPERATURE,
            messages: [{ role: 'user', content: promptText }],
          }),
        });
        if (!r.ok) {
          const errText = await r.text();
          const err = new Error(`Cerebras API error: ${r.status} — ${errText.slice(0, 200)}`);
          err.status = r.status;
          throw err;
        }
        const data = await r.json();
        return data.choices?.[0]?.message?.content || '';
      } catch (fetchErr) {
        if (fetchErr.name === 'AbortError') throw new Error('Cerebras AI timed out (>60s) — server is overloaded. Please try again in a moment.');
        throw fetchErr;
      } finally {
        clearTimeout(timeout);
      }
    }

    async function callGroqOnce(promptText, model) {
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 60000);
      try {
        const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          signal: ctrl.signal,
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + GROQ_API_KEY },
          body: JSON.stringify({
            model,
            max_tokens: AI_MAX_TOKENS,
            temperature: AI_TEMPERATURE,
            messages: [{ role: 'user', content: promptText }],
          }),
        });
        if (!r.ok) {
          const errText = await r.text();
          const err = new Error(`Groq API error: ${r.status} — ${errText.slice(0, 200)}`);
          err.status = r.status;
          err.body = errText;
          throw err;
        }
        const data = await r.json();
        return data.choices?.[0]?.message?.content || '';
      } catch (fetchErr) {
        if (fetchErr.name === 'AbortError') throw new Error('Groq AI timed out (>60s) — server is overloaded. Please try again in a moment.');
        throw fetchErr;
      } finally {
        clearTimeout(timeout);
      }
    }

    // Each provider function below handles its OWN model-deprecation
    // retry (try primary model, and if it comes back "removed/
    // deprecated", retry once with a known-current secondary model of
    // the SAME provider) before giving up on that provider entirely.
    async function tryGemini(promptText) {
      try {
        return await callGeminiOnce(promptText, GEMINI_MODEL);
      } catch (err) {
        const modelGone = (err.status === 404 || err.status === 400) && /not found|not supported|deprecated|does not exist/i.test(err.body || '');
        if (modelGone && GEMINI_MODEL !== GEMINI_SAFE_FALLBACK_MODEL) {
          console.warn(`[Gemini] Configured model "${GEMINI_MODEL}" was rejected as removed/deprecated — retrying once with fallback "${GEMINI_SAFE_FALLBACK_MODEL}".`);
          return await callGeminiOnce(promptText, GEMINI_SAFE_FALLBACK_MODEL);
        }
        throw err;
      }
    }
    async function tryGroq(promptText) {
      try {
        return await callGroqOnce(promptText, GROQ_MODEL);
      } catch (err) {
        const modelGone = err.status === 404 && /does not exist|decommissioned|deprecated/i.test(err.body || '');
        if (modelGone && GROQ_MODEL !== GROQ_SAFE_FALLBACK_MODEL) {
          console.warn(`[Groq] Configured model "${GROQ_MODEL}" was rejected as removed/deprecated — retrying once with fallback "${GROQ_SAFE_FALLBACK_MODEL}".`);
          return await callGroqOnce(promptText, GROQ_SAFE_FALLBACK_MODEL);
        }
        throw err;
      }
    }

    // ── Multi-provider priority chain ──────────────────────────────
    // Tries every ENABLED-AND-KEYED provider in order (Gemini → Cerebras
    // → Groq) and returns the first successful response. Each provider
    // is fully independent — a rate limit, an outage, or a deprecated
    // model on one never blocks the others from being tried. Only if
    // EVERY enabled provider fails does the request actually fail, and
    // the error surfaced is from the LAST provider tried (most likely
    // to be the most relevant one for the admin to act on).
    async function callGroq(promptText) {
      // NOTE: function name kept as callGroq to avoid touching call
      // sites below — it now tries multiple providers, Groq is just one
      // of them (off by default).
      const chain = [];
      if (geminiEnabled && GEMINI_API_KEY) chain.push({ name: 'Gemini', run: tryGemini });
      if (cerebrasEnabled && cerebrasKey) chain.push({ name: 'Cerebras', run: callCerebrasOnce });
      if (groqEnabled && GROQ_API_KEY) chain.push({ name: 'Groq', run: tryGroq });

      let lastErr = null;
      for (let i = 0; i < chain.length; i++) {
        try {
          const result = await chain[i].run(promptText);
          if (i > 0) console.warn(`[AI] "${chain[i].name}" succeeded after ${i} earlier provider(s) failed this request.`);
          return result;
        } catch (err) {
          console.warn(`[AI] Provider "${chain[i].name}" failed: ${err.message}`);
          lastErr = err;
          // fall through to the next enabled provider
        }
      }
      throw lastErr || new Error('No AI provider is enabled/configured.');
    }

    function tryParseAnalysis(rawText) {
      const cleaned = rawText.replace(/```json|```/g, '').trim();
      try { return JSON.parse(cleaned); } catch (_) { /* fall through to repair */ }
      // Repair attempt: slice out the outermost { ... } block, in case the
      // model added a leading/trailing sentence around otherwise-valid JSON.
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start !== -1 && end !== -1 && end > start) {
        try { return JSON.parse(cleaned.slice(start, end + 1)); } catch (_) { /* still broken */ }
      }
      return null;
    }

    let aiText = await callGroq(prompt);
    analysis = tryParseAnalysis(aiText);

    if (!analysis || typeof analysis !== 'object') {
      // Single retry with a stricter reminder — cheap insurance against a
      // one-off truncation/formatting slip, before we give up and error out.
      console.warn('/api/deep-analysis: first Groq response failed to parse — retrying once');
      aiText = await callGroq(prompt + '\n\nIMPORTANT: Reply with ONLY the raw JSON object. No markdown fences, no commentary before or after it.');
      analysis = tryParseAnalysis(aiText);
    }

    // FIX: Guard against null/non-object — prevents "Cannot access analysis before initialization" style errors
    if (!analysis || typeof analysis !== 'object') {
      throw new Error('AI returned invalid response after retry (expected JSON object). Please try again.');
    }

    // ══════════════════════════════════════════════════════════════
    // NEW: level1-4 built in JS from the SAME raw indicator values
    // already computed above (RSI/MACD/EMA/structure/OB/FVG/Fib/ADX/
    // funding/OI) instead of asking the AI to write ~30 prose fields
    // describing them. Those fields were pure restatement — "4H
    // structure shows bullish break of structure" instead of the
    // h4Struct='BOS_BULLISH' value it was generated from — so asking
    // the AI to write them out added no judgment, only output tokens
    // (which is what was burning through the free-tier TPM limits so
    // fast). The AI now only writes what genuinely needs judgment:
    // grade, confluenceScore, overallBias, summary, warning, and
    // level5 (entry/SL/TP). Field names/shape match exactly what
    // analysis.html already reads — nothing on the frontend changes.
    const fmtEMA = (arr) => arr && arr.length ? '$' + arr[arr.length - 1].toFixed(4) : 'N/A';
    const fmtDiv = (d) => !d ? 'None' : (d.type || d);
    const fmtOB = (ob) => !ob ? 'None' : `${ob.type} $${(ob.bodyLow ?? ob.low)}-$${(ob.bodyHigh ?? ob.high)}`;
    const fmtOBList = (list) => !list || !list.length ? 'None' : list.map(o => `${o.type} $${o.bodyLow}-$${o.bodyHigh}`).join(' | ');
    const fmtFVGList = (list) => !list || !list.length ? 'None' : list.map(f => `${f.type} $${f.low}-$${f.high}`).join(' | ');
    const bullBear = (s) => (s || '').includes('BULL') ? 'BULLISH' : (s || '').includes('BEAR') ? 'BEARISH' : 'NEUTRAL';

    analysis.level1 = {
      macroConclusion: bullBear(btcTrend),
      btcTrend: `BTC 4H trend is ${btcTrend.includes('BULL') ? 'bullish' : 'bearish'} (${btcTrend})`,
      fundingSignal: `Funding rate ${fundingRate != null ? fundingRate.toFixed(4) + '%' : 'N/A'} — ${fundingBias}`,
      oiSignal: `Open Interest trend=${oiData?.trend || 'N/A'}, signal=${oiData?.signal || 'N/A'}`,
      adxContext: `D1 ADX=${d1ADX.adx} (${d1ADX.strength}, ${d1ADX.trend}) · 4H ADX=${h4ADX.adx} (${h4ADX.strength}, ${h4ADX.trend})`,
    };
    analysis.level2 = {
      structureConclusion: bullBear(h4Struct),
      dailyStructure: d1Struct,
      dailyEMA: `EMA200=${fmtEMA(d1Ema200)} · ${d1Ema200.length ? (price > d1Ema200[d1Ema200.length-1] ? 'price is above it' : 'price is below it') : 'not enough daily history'}`,
      h4Structure: h4Struct,
      h4EMA: `20=${fmtEMA(h4Ema20)} · 50=${fmtEMA(h4Ema50)}`,
      h4Divergence: fmtDiv(h4Div),
      keyLevels: `4H S/R: ${h4SR.join(', ')} · 1D S/R: ${d1SR.join(', ')}`,
      orderBlock: h4OBs.length ? fmtOBList(h4OBs) : fmtOB(h4OB),
      fvgZones: fmtFVGList(h4FVGs),
      fibLevels: h4Fib ? `38.2=$${h4Fib.f382} · 50=$${h4Fib.f500} · 61.8=$${h4Fib.f618}` : 'N/A',
    };
    analysis.level3 = {
      momentumConclusion: bullBear(h1Struct),
      h1Structure: h1Struct,
      h1EMA: `20=${fmtEMA(h1Ema20)} · 50=${fmtEMA(h1Ema50)} · 200=${fmtEMA(h1Ema200)}`,
      h1RSI: `${h1RSI}`,
      h1Divergence: fmtDiv(h1Div),
      macdSignal: `hist=${h1MACDv.histogram} (prev=${h1MACDv.prevHistogram}) — ${h1MACDv.histogram > 0 ? 'bullish' : 'bearish'}`,
      bollingerSignal: `upper=$${h1BB.upper} mid=$${h1BB.middle} lower=$${h1BB.lower}`,
      volumeSignal: h1Vol.spike ? `Volume spike (${h1Vol.ratio}x average)` : `Normal (${h1Vol.ratio}x average)`,
    };
    analysis.level4 = {
      entryConclusion: analysis.overallBias === 'NEUTRAL' ? 'WAIT' : 'CONFIRMED',
      m15Structure: m15Struct,
      m15RSI: `${m15RSI}`,
      m15Divergence: fmtDiv(m15Div),
      macdCross: `hist=${m15MACDv.histogram}`,
      candlePattern: m15CP.pattern,
      volumeConfirm: m15Vol.spike ? `Volume spike (${m15Vol.ratio}x)` : `Normal (${m15Vol.ratio}x)`,
      fvgEntry: fmtFVGList(m15FVGs),
      sessionNote: ictData?.killZone?.inKillZone ? `Inside ${(ictData.killZone.activeZones || []).join(', ') || 'a'} kill zone` : 'Outside kill zone windows',
    };

    // ── Enforce confluence threshold — NEUTRAL if score too low ────
    const finalScore = analysis.confluenceScore || 0;
    if (finalScore < CONFLUENCE_THRESHOLD && analysis.overallBias !== 'NEUTRAL') {
      analysis.overallBias = 'NEUTRAL';
      analysis.summary = (analysis.summary || '') + ' (Score below threshold — watch zone only, no entry now.)';
      // level5.direction stays LONG/SHORT — it is the WATCH direction, not a trade signal
    }
    // Ensure level5.direction is never NEUTRAL — always LONG or SHORT
    // level5.direction = the LIMIT order direction (always directional, even when overallBias=NEUTRAL)
    if (analysis.level5 && (!analysis.level5.direction || analysis.level5.direction === 'NEUTRAL')) {
      // Use overallBias if directional, else derive from market structure
      let fallback = (analysis.overallBias === 'LONG' || analysis.overallBias === 'SHORT')
        ? analysis.overallBias
        : (d1Struct === 'BOS_BULLISH' || d1Struct === 'CHOCH_BULLISH') ? 'LONG'
        : (d1Struct === 'BOS_BEARISH' || d1Struct === 'CHOCH_BEARISH') ? 'SHORT'
        : (h4Struct === 'BOS_BULLISH' || h4Struct === 'CHOCH_BULLISH') ? 'LONG'
        : (h4Struct === 'BOS_BEARISH' || h4Struct === 'CHOCH_BEARISH') ? 'SHORT'
        : 'LONG';
      analysis.level5.direction = fallback;
    }

    // ══════════════════════════════════════════════════════════════
    // NEW: Cross-check the AI's self-reported confluenceScore against
    // the deterministic code-computed score, and gate grade/score on
    // BOTH multi-timeframe structural support AND that agreement —
    // instead of trusting the AI's number as-is. Also gives every
    // response a `blendedScore`/`effectiveGrade` that later steps
    // (SL sizing, R:R floor) key off, so a shaky signal doesn't get
    // the same treatment as a genuinely strong one.
    const tradeDirection = analysis.level5 ? analysis.level5.direction : (analysis.overallBias === 'SHORT' ? 'SHORT' : 'LONG');
    const codeScoreResult = computeDeterministicScore(tradeDirection);
    const scoreDivergence = Math.abs(finalScore - codeScoreResult.score);
    // Conservative: never let the DISPLAYED confidence exceed what the
    // code-verified indicators actually support. The AI can still be
    // right about nuance the raw numbers miss, but it can't outscore
    // what's independently verifiable.
    let blendedScore = Math.min(finalScore, codeScoreResult.score + 2); // +2 slack for AI-only context (news, memory, judgment)
    blendedScore = Math.round(blendedScore * 10) / 10;
    const scoreDivergenceWarning = scoreDivergence >= 3
      ? `AI self-rated confluenceScore=${finalScore}/10, but the independently code-computed score from the same indicators is ${codeScoreResult.score}/10 (${codeScoreResult.notes.join('; ')}). Large disagreement — treat the AI's grade with extra caution.`
      : null;

    // Multi-timeframe structural gate: if NEITHER H4 nor D1 structure
    // actually supports the trade direction, this cannot be a top-tier
    // signal no matter what score the AI or the point-system produced —
    // cap it at grade B / score 6.
    const isLongDir = tradeDirection === 'LONG';
    const h4Supports = (h4Struct || '').includes(isLongDir ? 'BULLISH' : 'BEARISH');
    const d1Supports = (d1Struct || '').includes(isLongDir ? 'BULLISH' : 'BEARISH');
    const mtfGateApplied = !h4Supports && !d1Supports;
    if (mtfGateApplied) {
      blendedScore = Math.min(blendedScore, 6);
      if (analysis.grade === 'S' || analysis.grade === 'A') analysis.grade = 'B';
    }
    let effectiveGrade = blendedScore >= 8.5 ? 'S' : blendedScore >= 7 ? 'A' : blendedScore >= 5 ? 'B' : 'C';
    // Never let effectiveGrade exceed what the AI itself claimed — only downgrade, never upgrade past the AI's own assessment.
    const gradeOrder = { S: 4, A: 3, B: 2, C: 1 };
    if (analysis.grade && gradeOrder[effectiveGrade] > gradeOrder[analysis.grade]) effectiveGrade = analysis.grade;
    // Make the downgrade actually visible where the frontend reads it — analysis.grade is what the S/A/B/C badge on screen renders, so it needs to reflect the cross-checked grade, not the AI's untouched claim.
    analysis.grade = effectiveGrade;

    // ── SL/TP VALIDATION — SL is treated as mandatory-correct, never just
    // trusted from the AI response as-is. Checks (in order): all six
    // numbers present and numeric; SL on the correct side of entry for
    // the direction; TP1/TP2/TP3 correctly ordered and on the correct
    // side; SL distance sane relative to ATR4H (not so tight it's noise-
    // stopped, not so wide risk is excessive); TP1 R:R meets a minimum.
    // If ANY check fails, the levels are replaced with a deterministic,
    // ATR-based fallback. Tested against 5 scenarios
    // (valid levels, wrong-side SL, bad TP order, too-tight SL, too-wide
    // SL, missing values) before shipping.
    //
    // BUG FIX (confidence-scaled sizing): the fallback used to apply the
    // SAME 1.5×ATR stop / 1R-2R-3R targets to every trade regardless of
    // how strong the setup actually was — a borderline Grade C trade and
    // a clean Grade S trade got identical risk sizing. The ATR multiple
    // now scales with effectiveGrade: tighter (more capital-efficient)
    // stop for high-conviction setups, wider stop for weaker ones (since
    // a weak setup that still passes needs more room to be right, or
    // should arguably not be sized the same as a strong one).
    //
    // BUG FIX (R:R floor too low): minimum acceptable TP1 R:R raised from
    // 0.8 to 1.2 — 0.8 let through trades risking more than they targeted
    // at TP1, which is a poor risk/reward floor for what's meant to be
    // "the best entry".
    function validateAndFixLevels(level5, currentPrice, atrH4, atrH1, grade) {
      if (!level5) return { fixed: false, warnings: ['level5 missing entirely'] };
      const isLong = level5.direction === 'LONG';
      const warnings = [];
      let needsFix = false;
      let { entryHigh, entryLow, sl, tp1val, tp2val, tp3val } = level5;

      const allNumeric = [entryHigh, entryLow, sl, tp1val, tp2val, tp3val].every(v => typeof v === 'number' && Number.isFinite(v));
      if (!allNumeric) { needsFix = true; warnings.push('Missing or non-numeric level(s)'); }

      if (!needsFix) {
        const entryMid = (entryHigh + entryLow) / 2;
        if (isLong && sl >= entryLow) { needsFix = true; warnings.push('SL not below entry for LONG'); }
        if (!isLong && sl <= entryHigh) { needsFix = true; warnings.push('SL not above entry for SHORT'); }
        if (!needsFix) {
          if (isLong && !(tp1val > entryHigh && tp2val > tp1val && tp3val > tp2val)) { needsFix = true; warnings.push('TP levels not properly ordered above entry for LONG'); }
          if (!isLong && !(tp1val < entryLow && tp2val < tp1val && tp3val < tp2val)) { needsFix = true; warnings.push('TP levels not properly ordered below entry for SHORT'); }
        }
        if (!needsFix && atrH4 > 0) {
          const slDistance = Math.abs(entryMid - sl);
          const atrMultiple = slDistance / atrH4;
          if (atrMultiple < 0.3) { needsFix = true; warnings.push(`SL too tight (${atrMultiple.toFixed(2)}x ATR4H) — easily noise-stopped`); }
          if (atrMultiple > 5) { needsFix = true; warnings.push(`SL too wide (${atrMultiple.toFixed(2)}x ATR4H) — excessive risk`); }
          if (!needsFix) {
            const reward1 = Math.abs(tp1val - entryMid);
            const rr1 = slDistance > 0 ? reward1 / slDistance : 0;
            if (rr1 < 1.2) { needsFix = true; warnings.push(`TP1 R:R too low (${rr1.toFixed(2)}, minimum 1.2)`); } // BUG FIX: floor raised 0.8 → 1.2
          }
        }
      }

      if (needsFix) {
        // BUG FIX: ATR multiplier now scales with signal confidence
        // instead of a flat 1.5x for every trade — S/A grade gets a
        // tighter, more capital-efficient stop; C grade (weakest signals
        // that still passed the other gates) gets a wider stop since it
        // needs more room to be right.
        const gradeMultiplier = { S: 1.2, A: 1.3, B: 1.5, C: 1.8 }[grade] || 1.5;
        const slDist = (atrH4 || currentPrice * 0.02) * gradeMultiplier;
        const newSl    = isLong ? currentPrice - slDist : currentPrice + slDist;
        const halfSpread = (atrH1 || currentPrice * 0.005) * 0.5;
        const newEntryLow  = currentPrice - halfSpread;
        const newEntryHigh = currentPrice + halfSpread;
        const newTp1 = isLong ? currentPrice + slDist * 1.5 : currentPrice - slDist * 1.5; // FIX: was 1R, which fails this validator's own 1.2R floor
        const newTp2 = isLong ? currentPrice + slDist * 2.5 : currentPrice - slDist * 2.5;
        const newTp3 = isLong ? currentPrice + slDist * 4 : currentPrice - slDist * 4;
        Object.assign(level5, {
          entryHigh: smartRound(newEntryHigh), entryLow: smartRound(newEntryLow), sl: smartRound(newSl),
          tp1val: smartRound(newTp1), tp2val: smartRound(newTp2), tp3val: smartRound(newTp3),
          entryZone: `$${smartRound(newEntryLow)} – $${smartRound(newEntryHigh)}`,
          stopLoss: `$${smartRound(newSl)}`, tp1: `$${smartRound(newTp1)}`, tp2: `$${smartRound(newTp2)}`, tp3: `$${smartRound(newTp3)}`,
          riskNote: `⚠️ Auto-corrected: the AI's original levels failed validation (${warnings.join('; ')}). Replaced with an ATR-based fallback (${gradeMultiplier}×ATR4H stop for grade ${grade || 'B'}, 1.5R/2.5R/4R targets).`,
        });
      }
      return { fixed: needsFix, warnings };
    }

    const levelCheck = validateAndFixLevels(analysis.level5, price, atr4h, atr1h, effectiveGrade);
    if (levelCheck.fixed) console.warn(`/api/deep-analysis: SL/TP auto-corrected for ${symbol} — ${levelCheck.warnings.join('; ')}`);

    // Fill rawData entry/sl/tp from AI level5 — ALWAYS fill even if NEUTRAL
    // This ensures entry/SL/TP show on screen regardless of direction
    if (analysis.level5) {
      rawData.entryHigh = analysis.level5.entryHigh || null;
      rawData.entryLow  = analysis.level5.entryLow  || null;
      rawData.sl        = analysis.level5.sl         || null;
      rawData.tp1       = analysis.level5.tp1val     || null;
      rawData.tp2       = analysis.level5.tp2val     || null;
      rawData.tp3       = analysis.level5.tp3val     || null;
      // NEW: Risk:Reward ratios — computed once, server-side, so the
      // frontend can just display them rather than each page re-deriving
      // its own (and potentially inconsistent) math.
      if ([rawData.entryHigh, rawData.entryLow, rawData.sl, rawData.tp1, rawData.tp2, rawData.tp3].every(v => typeof v === 'number')) {
        const entryMid = (rawData.entryHigh + rawData.entryLow) / 2;
        const riskDist = Math.abs(entryMid - rawData.sl);
        rawData.rrTp1 = riskDist > 0 ? round2(Math.abs(rawData.tp1 - entryMid) / riskDist) : null;
        rawData.rrTp2 = riskDist > 0 ? round2(Math.abs(rawData.tp2 - entryMid) / riskDist) : null;
        rawData.rrTp3 = riskDist > 0 ? round2(Math.abs(rawData.tp3 - entryMid) / riskDist) : null;
      }
    }


    // ══════════════════════════════════════════════════════════════
    // NEW: Proactive DCA plan — previously a DCA suggestion only ever
    // appeared reactively, mid-trade, in /api/trade-monitor (after a
    // pullback already happened). Users had no way to see, upfront in
    // the initial signal, where a sensible add-on point would be, or
    // what it would do to their SL/blended R:R if they used it. Reuses
    // the same H4 Fibonacci retracement structure the trade-monitor's
    // own DCA logic keys off (fib618 add-on level, fib786 as the wider
    // SL if DCA fills) — just computed once at signal time instead of
    // waiting for it to become relevant mid-trade.
    let dcaPlan = null;
    if (ENABLE_DCA_PLAN && analysis.level5 && h4Fib && typeof analysis.level5.sl === 'number' && typeof analysis.level5.tp1val === 'number') {
      const isLongDca = analysis.level5.direction === 'LONG';
      const fibDirectionMatches = isLongDca ? h4Fib.direction === 'BULLISH_RETRACE' : h4Fib.direction === 'BEARISH_RETRACE';
      if (fibDirectionMatches) {
        const entryMid = (analysis.level5.entryHigh + analysis.level5.entryLow) / 2;
        const dcaPrice = h4Fib.f618;
        // The DCA point only makes sense if it's further from current price than the entry itself (i.e. an actual pullback add-on, not inside the entry zone)
        const dcaValid = isLongDca ? dcaPrice < entryMid : dcaPrice > entryMid;
        if (dcaValid) {
          const dcaAdjustedSL = h4Fib.f786;
          // Only ever widen the SL if DCA fills, never tighten it
          const finalDcaSL = isLongDca
            ? Math.min(analysis.level5.sl, dcaAdjustedSL)
            : Math.max(analysis.level5.sl, dcaAdjustedSL);
          const blendedEntry = (entryMid + dcaPrice) / 2; // assumes an equal-size add-on
          const blendedRiskDist = Math.abs(blendedEntry - finalDcaSL);
          const blendedRRTp1 = blendedRiskDist > 0 ? round2(Math.abs(analysis.level5.tp1val - blendedEntry) / blendedRiskDist) : null;
          dcaPlan = {
            dcaPrice: smartRound(dcaPrice),
            dcaCondition: `Price pulls back to the H4 61.8% Fib retracement ($${smartRound(dcaPrice)}) while D1 structure stays ${isLongDca ? 'bullish' : 'bearish'} — the same condition the live trade monitor re-checks once this trade is open.`,
            dcaAdjustedSL: smartRound(finalDcaSL),
            dcaSlNote: finalDcaSL !== analysis.level5.sl
              ? `⚠️ If you DCA at this level, move your SL to $${smartRound(finalDcaSL)} (H4 78.6% Fib) — your original SL no longer makes sense once the average entry moves.`
              : `Your original SL ($${smartRound(analysis.level5.sl)}) already covers this DCA level — no change needed if it fills.`,
            blendedEntryPrice: smartRound(blendedEntry),
            blendedRRTp1,
            note: 'This is a PLANNED add-on level shown upfront, not a live trigger — confirm price action before actually adding to the position.',
          };
        }
      }
    }

    // NEW: OTE-zone entry anchoring — the AI is told about the OTE zone
    // in the prompt as text, but nothing previously verified it actually
    // placed the entry zone there when one applied. This flags (does not
    // silently override) a mismatch instead of trusting the AI blindly.
    let entryOteMismatch = null;
    if (analysis.level5 && typeof analysis.level5.entryLow === 'number' && typeof analysis.level5.entryHigh === 'number') {
      const oteM15c = ictData?.oteZone?.m15;
      const oteH1c = ictData?.oteZone?.h1;
      const activeOte = oteM15c?.inZone ? oteM15c : (oteH1c?.inZone ? oteH1c : null);
      if (activeOte) {
        const overlaps = analysis.level5.entryLow <= activeOte.zoneHigh && analysis.level5.entryHigh >= activeOte.zoneLow;
        if (!overlaps) {
          entryOteMismatch = `Price is currently inside ICT's Optimal Trade Entry zone ($${activeOte.zoneLow}-$${activeOte.zoneHigh}), but this signal's entry zone ($${analysis.level5.entryLow}-$${analysis.level5.entryHigh}) doesn't overlap it. Not necessarily wrong, but worth a second look before entering.`;
        }
      }
    }

    // NEW: Win-rate calibration — surfaces the ACTUAL historical win rate
    // for this grade from real recorded outcomes (same data source as
    // /api/admin/signal-performance), instead of the grade badge being
    // pure theory with no track record behind it. Non-blocking: a DB
    // hiccup here never fails the analysis itself.
    let historicalCalibration = null;
    try {
      const since90 = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const gradeTrades = await PT.find({ status: 'CLOSED', grade: effectiveGrade, closedAt: { $gte: since90 } }).select('pnl').lean();
      if (gradeTrades.length >= 10) {
        const wins = gradeTrades.filter(t => t.pnl > 0).length;
        const winRatePct = round2(100 * wins / gradeTrades.length);
        historicalCalibration = { grade: effectiveGrade, sampleSize: gradeTrades.length, winRatePct, windowDays: 90 };
        if (winRatePct < 40) {
          historicalCalibration.warning = `Grade ${effectiveGrade} signals have only won ${winRatePct}% of the time over the last 90 days (${gradeTrades.length} closed trades) — below what the grade badge implies. Treat with extra caution until this improves.`;
        }
      } else {
        historicalCalibration = { grade: effectiveGrade, sampleSize: gradeTrades.length, winRatePct: null, windowDays: 90, note: 'Not enough closed trades yet for this grade to calculate a reliable win rate.' };
      }
    } catch (_) { /* non-blocking */ }

    // ── Save thesis for next analysis comparison ───────────────
    thesisState.set(thesisKey, {
      bias:     analysis.overallBias,
      score:    finalScore,
      d1Struct, h4Struct,
      ts:       Date.now(),
    });


    // ── Fibonacci pullback depth (for RETRACEMENT warnings) ───
    let fibLevels = null;
    if (prevThesis && thesisStatus === 'RETRACEMENT') {
      const swing = prevThesis.swingHigh || price * 1.05;
      const swingLow = prevThesis.swingLow || price * 0.92;
      const range = swing - swingLow;
      fibLevels = {
        p382: parseFloat((swing - range * 0.382).toFixed(4)),
        p500: parseFloat((swing - range * 0.500).toFixed(4)),
        p618: parseFloat((swing - range * 0.618).toFixed(4)),
        p786: parseFloat((swing - range * 0.786).toFixed(4)),
      };
    }
    // Save swing levels for next time
    thesisState.set(thesisKey, {
      ...thesisState.get(thesisKey),
      swingHigh: Math.max(...h4c.slice(-20).map(c=>c.high)),
      swingLow:  Math.min(...h4c.slice(-20).map(c=>c.low)),
    });

    res.json({
      success: true,
      coin,
      price,
      confluenceScore: blendedScore, // BUG FIX: was the AI's raw, unverified finalScore — now the cross-checked, code-verified score
      aiRawScore: finalScore,        // NEW: the AI's original self-reported score, kept for transparency/debugging
      codeScore: codeScoreResult.score, // NEW: the independent, deterministic code-computed score
      scoreDivergenceWarning,        // NEW: non-null when AI vs code scores disagree by 3+
      mtfStructureGateApplied: mtfGateApplied, // NEW: true if grade was capped because neither H4 nor D1 structure supports the direction
      dcaPlan,                       // NEW: proactive DCA add-on plan (null if the fib structure doesn't support one)
      entryOteMismatch,              // NEW: non-null if price is in the ICT OTE zone but the entry zone doesn't overlap it
      historicalCalibration,         // NEW: real recorded win-rate for this grade over the last 90 days
      thesisStatus,
      fibLevels,
      earlyWarnings,
      newsRisk: newsRiskFlag,
      liquidityWarning,
      ictData,   // NEW: killZone, premiumDiscount, liquiditySweep, fibExtensions
      slTpAutoCorrected: levelCheck.fixed, // NEW: true if the AI's original SL/TP failed validation and were replaced
      marketMemory: memoryContext.summary, // NEW: 7-day observed behavior summary (null if collector hasn't run long enough yet)
      analysis,
      rawData,
      // Advanced indicators for frontend display
      adv: {
        adx:          { h4: h4ADX, d1: d1ADX, h1: h1ADX },
        orderBlocks:  { h4: h4OBs, d1: d1OBs, h1: h1OBs },
        fibonacci:    { h4: h4Fib, d1: d1Fib },
        openInterest: oiData,
      },
      // NEW: EXPORT — the exact same prompt text (every indicator value,
      // ICT reading, funding/OI context, market memory summary — literally
      // everything) that was sent to the AI provider for this analysis.
      // Purely additive: does not change how this route behaves, does not
      // affect grade/score/entry/SL/TP in any way. Lets a user download
      // this and hand it to any OTHER AI (ChatGPT, Claude, etc.) they
      // want a second opinion from, using the exact same underlying data
      // this platform already gathered.
      aiContextExport: prompt,
    });


  } catch(err) {
    console.error('/api/deep-analysis error:', err.message);
    res.status(500).json({ success:false, error:err.message });
  }
});

app.post('/api/trade-monitor', verifyToken, async (req, res) => {
  try {
    const { tradeId, pair, direction, entry, sl, tp1, tp2, tp3, size } = req.body;
    if (!pair || !direction || !entry)
      return res.status(400).json({ success: false, error: 'pair, direction, entry required.' });

    const normalizedPair = normalizePair(pair);
    const currentPrice = await getLivePrice(normalizedPair);
    if (!currentPrice) return res.status(502).json({ success: false, error: `Could not fetch live price for ${normalizedPair}.` });

    // ── Fetch 4 timeframes ──────────────────────────────────────
    async function getKlines(sym, interval, limit) {
      let klines = null;
      try {
        const fr = await fetchWithTimeout(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${interval}&limit=${limit}`, { timeoutMs: 8000 }); // BUG FIX: was a bare fetch() with no timeout
        if (fr.ok) { const d = await fr.json(); if (Array.isArray(d) && d.length > 5) klines = d; }
      } catch(_) {}
      if (!klines) {
        try {
          const sr = await fetchWithTimeout(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=${interval}&limit=${limit}`, { timeoutMs: 8000 }); // BUG FIX: was a bare fetch() with no timeout
          if (sr.ok) { const d = await sr.json(); if (Array.isArray(d) && d.length > 5) klines = d; }
        } catch(_) {}
      }
      if (!klines) return [];
      return klines.map(k => ({ open:+k[1], high:+k[2], low:+k[3], close:+k[4], volume:+k[5] }));
    }

    const [m15k, h1k, h4k, d1k] = await Promise.all([
      getKlines(normalizedPair, '15m', 100),
      getKlines(normalizedPair, '1h',  250),
      getKlines(normalizedPair, '4h',  100),
      getKlines(normalizedPair, '1d',  250),
    ]);

    // ── Shared indicator helpers ────────────────────────────────
    function monRsi(closes, period=14) {
      if (closes.length < period + 2) return 50;
      let g=0, l=0;
      for (let i=1; i<=period; i++) { const d=closes[i]-closes[i-1]; d>=0?g+=d:l-=d; }
      let ag=g/period, al=l/period;
      for (let i=period+1; i<closes.length; i++) {
        const d=closes[i]-closes[i-1];
        ag=(ag*(period-1)+(d>0?d:0))/period;
        al=(al*(period-1)+(d<0?-d:0))/period;
      }
      if (al===0) return 100; if (ag===0) return 0;
      return parseFloat((100-100/(1+ag/al)).toFixed(1));
    }
    function monEma(arr, n) {
      if (arr.length < n) return arr[arr.length-1] || 0;
      const k=2/(n+1); let v=arr.slice(0,n).reduce((a,b)=>a+b,0)/n;
      for (let i=n; i<arr.length; i++) v=arr[i]*k+v*(1-k);
      return parseFloat(v.toFixed(6));
    }
    function monMacd(closes) {
      if (closes.length < 35) return { signal: 'NEUTRAL', hist: 0 };
      // FIXED: EMA-12 uses k=2/(12+1), EMA-26 uses k=2/(26+1)
      const k12=2/(12+1), k26=2/(26+1), k9=2/(9+1);
      let e12=closes.slice(0,12).reduce((a,b)=>a+b,0)/12;
      let e26=closes.slice(0,26).reduce((a,b)=>a+b,0)/26;
      // Advance e12 to bar 25 so both EMAs start at the same bar
      for (let i=12; i<26; i++) e12=closes[i]*k12+e12*(1-k12);
      // Build MACD line array from bar 26 onward
      const macdArr=[];
      for (let i=26; i<closes.length; i++) {
        e12=closes[i]*k12+e12*(1-k12);
        e26=closes[i]*k26+e26*(1-k26);
        macdArr.push(e12-e26);
      }
      if (macdArr.length < 9) return { signal: 'NEUTRAL', hist: 0 };
      // Signal line = EMA9 of MACD line (true histogram = MACD − Signal)
      let sig=macdArr.slice(0,9).reduce((a,b)=>a+b,0)/9;
      for (let i=9; i<macdArr.length; i++) sig=macdArr[i]*k9+sig*(1-k9);
      const hist=parseFloat((macdArr[macdArr.length-1]-sig).toFixed(6));
      return { signal: hist>0?'BULLISH':'BEARISH', hist };
    }
    function monStruct(candles) {
      if (candles.length < 20) return 'RANGING';
      const c = candles.slice(-20);
      const mid = Math.floor(c.length/2);
      const pHH = Math.max(...c.slice(0,mid).map(x=>x.high));
      const pLL = Math.min(...c.slice(0,mid).map(x=>x.low));
      const cHH = Math.max(...c.slice(mid).map(x=>x.high));
      const cLL = Math.min(...c.slice(mid).map(x=>x.low));
      const last = c[c.length-1].close;
      // FIX: Require BOTH wicks AND close confirmation to avoid fakeouts
      if (cHH>pHH && last>pHH) return 'BOS_BULLISH';
      if (cLL<pLL && last<pLL) return 'BOS_BEARISH';
      if (cHH>pHH) return 'CHOCH_BULLISH';
      if (cLL<pLL) return 'CHOCH_BEARISH';
      return 'RANGING';
    }
    function monAtr(candles, n=14) {
      if (candles.length < n+1) return 0;
      const trs = candles.slice(1).map((c,i) => Math.max(c.high-c.low, Math.abs(c.high-candles[i].close), Math.abs(c.low-candles[i].close)));
      let atr = trs.slice(0,n).reduce((a,b)=>a+b,0)/n;
      for (let i=n; i<trs.length; i++) atr=(atr*(n-1)+trs[i])/n;
      return parseFloat(atr.toFixed(6));
    }
    function _da_volRatio(candles, n=20) {
      if (candles.length < n+1) return 1;
      const avg = candles.slice(-n-1,-1).reduce((a,c)=>a+c.volume,0)/n;
      return avg > 0 ? parseFloat((candles[candles.length-1].volume/avg).toFixed(2)) : 1;
    }

    // ── Compute indicators ──────────────────────────────────────
    const m15c = m15k.slice(-50), h1c = h1k.slice(-80), h4c = h4k.slice(-80), d1c = d1k.slice(-30);
    const m15cl = m15c.map(x=>x.close), h1cl = h1c.map(x=>x.close), h4cl = h4c.map(x=>x.close), d1cl = d1c.map(x=>x.close);

    const m15RSI = monRsi(m15cl);
    const h1RSI  = monRsi(h1cl);
    const h4RSI  = monRsi(h4cl);

    const h1Ema20  = monEma(h1cl, 20);
    const h1Ema50  = monEma(h1cl, 50);
    // EMA200: use full raw klines arrays (not sliced) so 200 bars are always available
    const h1Ema200 = monEma(h1k.map(x=>x.close), 200);
    const d1Ema200 = monEma(d1k.map(x=>x.close), 200);
    const h4Ema20  = monEma(h4cl, 20);
    const h4Ema50  = monEma(h4cl, 50);

    const h1MACD = monMacd(h1cl);
    const h4MACD = monMacd(h4cl);

    const m15Struct = monStruct(m15c);
    const h1Struct  = monStruct(h1c);
    const h4Struct  = monStruct(h4c);
    const d1Struct  = monStruct(d1c);

    const h4ATR = monAtr(h4c);
    const h1ATR = monAtr(h1c);
    const h1VolR = _da_volRatio(h1c);

    // ── EMA alignment signals ───────────────────────────────────
    const priceAboveEma20H1  = currentPrice > h1Ema20;
    const priceAboveEma50H1  = currentPrice > h1Ema50;
    const priceAboveEma200H1 = currentPrice > h1Ema200;
    const priceAboveD1Ema200 = currentPrice > d1Ema200;
    const ema20AboveEma50H4  = h4Ema20 > h4Ema50;

    // ── Fibonacci from D1 swing ─────────────────────────────────
    const isLong    = direction === 'LONG';
    const entryNum  = parseFloat(entry);
    const slNum     = parseFloat(sl)  || null;
    const tp1Num    = parseFloat(tp1) || null;

    const d1Highs = d1c.map(c=>c.high), d1Lows = d1c.map(c=>c.low);
    const swingHigh = Math.max(...d1Highs.slice(-20));
    const swingLow  = Math.min(...d1Lows.slice(-20));
    const range     = Math.max(swingHigh - swingLow, entryNum * 0.01);
    const fib382 = isLong ? swingHigh - range*0.382 : swingLow + range*0.382;
    const fib500 = isLong ? swingHigh - range*0.500 : swingLow + range*0.500;
    const fib618 = isLong ? swingHigh - range*0.618 : swingLow + range*0.618;
    const fib786 = isLong ? swingHigh - range*0.786 : swingLow + range*0.786;

    const pullbackPct = isLong
      ? Math.max(0, (entryNum-currentPrice)/entryNum*100)
      : Math.max(0, (currentPrice-entryNum)/entryNum*100);
    let pullbackZone = 'NONE';
    if (isLong) {
      if      (currentPrice <= fib786) pullbackZone = 'CRITICAL';
      else if (currentPrice <= fib618) pullbackZone = 'DEEP';
      else if (currentPrice <= fib500) pullbackZone = 'NORMAL';
      else if (currentPrice <= fib382) pullbackZone = 'SHALLOW';
    } else {
      if      (currentPrice >= fib786) pullbackZone = 'CRITICAL';
      else if (currentPrice >= fib618) pullbackZone = 'DEEP';
      else if (currentPrice >= fib500) pullbackZone = 'NORMAL';
      else if (currentPrice >= fib382) pullbackZone = 'SHALLOW';
    }

    // ── Structure checks ────────────────────────────────────────
    // FIX: RANGING ≠ against trade — only ACTIVE opposite BOS is a threat
    const h4AgainstTrade = isLong ? h4Struct === 'BOS_BEARISH' : h4Struct === 'BOS_BULLISH';
    const d1AgainstTrade = isLong ? d1Struct === 'BOS_BEARISH' : d1Struct === 'BOS_BULLISH';
    const h4ForTrade     = isLong ? h4Struct.includes('BULLISH') : h4Struct.includes('BEARISH');
    const d1ForTrade     = isLong ? d1Struct.includes('BULLISH') : d1Struct.includes('BEARISH');

    const tp1Hit = tp1Num && (isLong ? currentPrice >= tp1Num*0.998 : currentPrice <= tp1Num*1.002);
    const slClose = slNum && Math.abs(currentPrice-slNum)/currentPrice < 0.008; // 0.8% from SL

    // RSI confluence
    const rsiOversold  = h4RSI < 35 && h1RSI < 40;  // LONG add zone
    const rsiOverbought = h4RSI > 65 && h1RSI > 60; // SHORT add zone

    // ── Decision engine ─────────────────────────────────────────
    let action='HOLD', reason='', dcaLevel=null, newSL=null, slMoveTarget=null;
    const warnings = [];

    if (h4AgainstTrade && d1AgainstTrade) {
      // BOTH timeframes actively broken against trade — real invalidation
      action = 'CLOSE';
      reason = `Structure fully invalidated: H4 (${h4Struct}) and D1 (${d1Struct}) both flipped ${isLong?'bearish':'bullish'}. Your ${direction} thesis is broken.`;
    } else if (pullbackZone === 'CRITICAL' && h4AgainstTrade) {
      // 78.6% pullback WITH H4 flip — double confirmation of reversal
      action = 'CLOSE';
      reason = `Price breached 78.6% Fib ($${fib786.toFixed(4)}) AND H4 structure flipped (${h4Struct}). High probability of full reversal.`;
    } else if (slClose) {
      action = 'CLOSE';
      reason = `Price within 0.8% of Stop Loss ($${slNum}). R:R is no longer valid — protect capital by closing.`;
    } else if (tp1Hit) {
      action = 'MOVE_SL';
      slMoveTarget = entryNum;
      reason = `TP1 ($${tp1Num}) reached! Move Stop Loss to Break-Even ($${entryNum.toFixed(4)}) to protect profit. ${Math.round(TP1_CLOSE_FRACTION*100)}% of the position is locked in.`;
    } else if (ENABLE_DCA_PLAN && pullbackZone === 'DEEP' && d1ForTrade && (isLong ? rsiOversold : rsiOverbought)) {
      // DCA zone: 61.8% pullback + D1 intact + RSI oversold/overbought
      dcaLevel = parseFloat(fib618.toFixed(4));
      newSL = slNum ? parseFloat((isLong ? Math.min(slNum, fib786) : Math.max(slNum, fib786)).toFixed(4)) : null;
      action = 'DCA';
      reason = `Price at 61.8% Fib ($${fib618.toFixed(4)}) + D1 structure intact (${d1Struct}) + RSI confirms zone (${isLong?'H4='+h4RSI+' oversold':'H4='+h4RSI+' overbought'}). Valid DCA level.`;
    } else if (pullbackZone === 'DEEP' && !d1ForTrade) {
      // Deep pullback but D1 neutral — caution
      warnings.push(`⚠️ Price at 61.8% Fib ($${fib618.toFixed(4)}) but D1 structure is ${d1Struct} — DCA risk is higher`);
      action = 'HOLD';
      reason = `Significant pullback to 61.8% Fib but D1 structure (${d1Struct}) is not clearly ${isLong?'bullish':'bearish'}. No DCA — wait for confirmation.`;
    } else if (pullbackZone === 'CRITICAL' && !h4AgainstTrade) {
      // Critical pullback but structure still intact — watch closely
      warnings.push(`🔴 Price below 78.6% Fib ($${fib786.toFixed(4)}) — near invalidation zone`);
      action = 'HOLD';
      reason = `Deep pullback to 78.6% Fib zone but H4 structure (${h4Struct}) has not confirmed reversal yet. Watch closely — if H4 closes ${isLong?'bearish':'bullish'} consider exit.`;
    } else {
      // Normal hold
      const emaTrend = isLong
        ? (priceAboveEma20H1?'above EMA20':'below EMA20') + (priceAboveEma50H1?' + above EMA50':' + below EMA50')
        : (!priceAboveEma20H1?'below EMA20':'above EMA20');
      const trendText = (d1ForTrade?'D1 ✓':'D1 ranging') + ' · ' + (h4ForTrade?'H4 ✓':'H4 ranging');
      reason = pullbackZone === 'NONE'
        ? `Trade is in profit territory (${trendText}). H4 RSI ${h4RSI}, 1H ${emaTrend}. Continue holding — target TP${tp1Hit?'2':'1'}.`
        : `Pullback (${pullbackZone} — ${pullbackPct.toFixed(1)}%) within normal range. Structures: ${trendText}. H4 RSI ${h4RSI}. Hold.`;
    }

    // Additional warnings
    if (h4AgainstTrade && !d1AgainstTrade) warnings.push(`⚠️ H4 structure flipped ${isLong?'bearish':'bullish'} (${h4Struct}) — D1 still holds but monitor closely`);
    if (!h4ForTrade && !h4AgainstTrade) warnings.push(`ℹ️ H4 structure is RANGING — no clear momentum confirmation for your ${direction}`);
    if (h1MACD.signal !== (isLong?'BULLISH':'BEARISH')) warnings.push(`ℹ️ 1H MACD is ${h1MACD.signal} — against ${direction} direction`);
    if (h1VolR > 2.5 && action !== 'CLOSE') warnings.push(`📊 High volume spike on 1H (${h1VolR}×) — significant move may be starting`);

    // ── EMA alignment summary ───────────────────────────────────
    const emaAlignment = isLong
      ? { ok: priceAboveEma20H1 && priceAboveEma50H1, desc: (priceAboveEma20H1?'✅':'❌')+' EMA20  '+(priceAboveEma50H1?'✅':'❌')+' EMA50  '+(priceAboveEma200H1?'✅':'❌')+' H1-EMA200  '+(priceAboveD1Ema200?'✅':'❌')+' D1-EMA200' }
      : { ok: !priceAboveEma20H1 && !priceAboveEma50H1, desc: (!priceAboveEma20H1?'✅':'❌')+' <EMA20  '+(!priceAboveEma50H1?'✅':'❌')+' <EMA50  '+(!priceAboveEma200H1?'✅':'❌')+' <H1-EMA200  '+(!priceAboveD1Ema200?'✅':'❌')+' <D1-EMA200' };

    res.json({
      success: true,
      pair: normalizedPair,
      direction,
      currentPrice,
      action,
      reason,
      warnings,
      // Multi-TF indicators
      indicators: {
        rsi:  { m15: m15RSI, h1: h1RSI, h4: h4RSI },
        macd: { h1: h1MACD.signal, h4: h4MACD.signal },
        ema:  { h1_20: h1Ema20, h1_50: h1Ema50, h1_200: h1Ema200, h4_20: h4Ema20, h4_50: h4Ema50, d1_200: d1Ema200 },
        struct: { m15: m15Struct, h1: h1Struct, h4: h4Struct, d1: d1Struct },
        atr: { h4: h4ATR, h1: h1ATR },
        volume: { h1Ratio: h1VolR },
        emaAlignment,
      },
      structureIntact: { h4: h4ForTrade, d1: d1ForTrade },
      h4Struct, d1Struct,
      pullbackZone,
      pullbackPct: parseFloat(pullbackPct.toFixed(2)),
      fibonacci: {
        fib382: parseFloat(fib382.toFixed(4)),
        fib500: parseFloat(fib500.toFixed(4)),
        fib618: parseFloat(fib618.toFixed(4)),
        fib786: parseFloat(fib786.toFixed(4)),
      },
      dcaLevel, newSL, slMoveTarget,
      invalidationLevel: parseFloat(fib786.toFixed(4)),
      tp1Hit,
    });
  } catch(err) {
    console.error('/api/trade-monitor error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});
// ═══════════════════════════════════════════════════════════════
//  ADMIN — Users API
// ═══════════════════════════════════════════════════════════════

/* GET /api/admin/users — list all users */
app.get('/api/admin/users', verifyAdmin, async (req, res) => {
  try {
    const users = await User.find({}).sort({ createdAt: -1 }).lean();
    res.json({ success: true, users });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* POST /api/admin/users — admin manually registers a user (works even when
   public self-registration is turned off). Creates the Firebase Auth account
   AND the matching MongoDB user in one step. */
app.post('/api/admin/users', verifyAdmin, async (req, res) => {
  try {
    const email       = (req.body.email || '').trim().toLowerCase();
    const password    = req.body.password || '';
    const displayName = (req.body.displayName || '').trim();
    const plan        = ['free','pro','elite'].includes(req.body.plan) ? req.body.plan : 'free';

    if (!email) return res.status(400).json({ success: false, error: 'Email is required.' });
    if (!password || password.length < 8) return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });

    // Create the Firebase Auth account
    let fbUser;
    try {
      fbUser = await admin.auth().createUser({ email, password, displayName: displayName || undefined });
    } catch(fbErr) {
      const msg = fbErr.code === 'auth/email-already-exists'
        ? 'This email is already registered.'
        : (fbErr.message || 'Failed to create account.');
      return res.status(400).json({ success: false, error: msg });
    }

    // Create the matching MongoDB user document
    let dbUser;
    try {
      dbUser = await User.create({
        uid: fbUser.uid,
        email,
        displayName: displayName || '',
        role: ADMIN_EMAILS.includes(email) ? 'admin' : 'user',
        plan,
        paperBalance: 1000,
      });
    } catch(dbErr) {
      // Roll back the Firebase account if DB write fails, so we don't leave an orphaned auth user
      try { await admin.auth().deleteUser(fbUser.uid); } catch(_) {}
      return res.status(500).json({ success: false, error: 'Failed to save user: ' + dbErr.message });
    }

    res.json({ success: true, user: dbUser });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* PATCH /api/admin/users/:uid — update user (suspend, plan, etc.) */
app.patch('/api/admin/users/:uid', verifyAdmin, async (req, res) => {
  try {
    const allowed = ['suspended','suspendReason','plan','role','maintenance','maintenanceMsg'];
    const update  = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
    const user = await User.findOneAndUpdate({ uid: req.params.uid }, update, { new: true });
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });
    res.json({ success: true, user });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* DELETE /api/admin/users/:uid — delete user from DB and Firebase */
app.delete('/api/admin/users/:uid', verifyAdmin, async (req, res) => {
  try {
    await User.findOneAndDelete({ uid: req.params.uid });
    try { await admin.auth().deleteUser(req.params.uid); } catch(_) {}
    res.json({ success: true });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════
//  ADMIN — Stats API
// ═══════════════════════════════════════════════════════════════

/* GET /api/admin/stats */
app.get('/api/admin/stats', verifyAdmin, async (req, res) => {
  try {
    const [totalUsers, activeSignals, openReports, pendingBalReqs] = await Promise.all([
      User.countDocuments({}),
      Signal.countDocuments({ active: true }),
      Report.countDocuments({ status: 'open' }),
      mongoose.models.BalanceRequest
        ? mongoose.models.BalanceRequest.countDocuments({ status: 'pending' })
        : 0,
    ]);
    res.json({ success: true, stats: { totalUsers, activeSignals, openReports, pendingBalReqs } });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════
//  NEW — Signal Outcome Tracking (the feedback loop)
//  Answers the actual question, with real numbers, instead of assuming
//  ICT/SMC confluence scoring works: "did trades opened with a higher
//  confluenceScore actually win more often than lower-score ones?"
//  Only counts trades with status:'CLOSED' AND a confluenceScore recorded
//  — older trades opened before this field existed are excluded rather
//  than silently counted as score=null (which would corrupt the buckets).
// ═══════════════════════════════════════════════════════════════
app.get('/api/admin/signal-performance', verifyAdmin, async (req, res) => {
  try {
    const daysBack = Math.min(parseInt(req.query.days) || 90, 365);
    const since = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

    const trades = await PT.find({
      status: 'CLOSED',
      confluenceScore: { $ne: null },
      closedAt: { $gte: since },
    }).select('confluenceScore grade pnl pnlPct direction pair closedAt').lean();

    if (!trades.length) {
      return res.json({ success: true, totalTrades: 0, byScore: [], byGrade: [], overall: null, note: 'No closed trades with a recorded confluenceScore yet in this window — this fills in as trades opened after this feature was deployed actually close.' });
    }

    function summarize(group) {
      const n = group.length;
      const wins = group.filter(t => t.pnl > 0).length;
      const totalPnl = group.reduce((s, t) => s + (t.pnl || 0), 0);
      const avgPnlPct = group.reduce((s, t) => s + (t.pnlPct || 0), 0) / n;
      return { count: n, wins, losses: n - wins, winRatePct: round2(100 * wins / n), totalPnl: round2(totalPnl), avgPnlPct: round2(avgPnlPct) };
    }

    // Bucket by confluenceScore (0-10)
    const byScoreMap = {};
    for (const t of trades) {
      const k = t.confluenceScore;
      (byScoreMap[k] = byScoreMap[k] || []).push(t);
    }
    const byScore = Object.keys(byScoreMap).map(k => ({ score: parseInt(k), ...summarize(byScoreMap[k]) })).sort((a, b) => a.score - b.score);

    // Bucket by grade (S/A/B/C)
    const byGradeMap = {};
    for (const t of trades) {
      const k = t.grade || 'UNKNOWN';
      (byGradeMap[k] = byGradeMap[k] || []).push(t);
    }
    const gradeOrder = ['S', 'A', 'B', 'C', 'UNKNOWN'];
    const byGrade = gradeOrder.filter(g => byGradeMap[g]).map(g => ({ grade: g, ...summarize(byGradeMap[g]) }));

    res.json({
      success: true,
      totalTrades: trades.length,
      windowDays: daysBack,
      byScore,   // [{score, count, wins, losses, winRatePct, totalPnl, avgPnlPct}]
      byGrade,   // [{grade, count, wins, losses, winRatePct, totalPnl, avgPnlPct}]
      overall: summarize(trades),
    });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════
//  NEW — Backtest Engine API (admin-only — Binance-intensive, compute-
//  heavy; a regular user triggering many of these could hammer Binance
//  and degrade the live dashboard's own rate-limit budget)
// ═══════════════════════════════════════════════════════════════

/* POST /api/backtest/run — starts a backtest job in the BACKGROUND and
   returns immediately with a runId. The actual simulation (which can take
   anywhere from a few seconds to a couple minutes depending on
   candleCount) is never awaited inline in this handler — that would risk
   an HTTP timeout on a slow VPS/proxy for larger runs. The frontend polls
   GET /api/backtest/runs/:id until status flips to 'completed'/'failed'. */
app.post('/api/backtest/run', verifyAdmin, async (req, res) => {
  try {
    const symbolRaw = (req.body.symbol || '').trim();
    if (!symbolRaw) return res.status(400).json({ success: false, error: 'symbol is required.' });
    const timeframe = ['15m','1h','4h','1d'].includes(req.body.timeframe) ? req.body.timeframe : '4h';
    const candleCount = Number.isFinite(parseInt(req.body.candleCount, 10)) ? parseInt(req.body.candleCount, 10) : 1000;

    const run = await BacktestRun.create({
      symbol: symbolRaw.toUpperCase(),
      timeframe,
      candleCount,
      status: 'running',
      requestedBy: req.user?.uid || 'admin',
    });

    res.json({ success: true, runId: run._id });

    // Fire-and-forget — deliberately AFTER res.json() above, so the HTTP
    // response has already been sent. Errors here are caught and saved
    // onto the run document itself (polled by the frontend), never thrown
    // into the void or crashing the server process.
    backtestEngine.runBacktest({
      symbol: run.symbol,
      timeframe: run.timeframe,
      candleCount: run.candleCount,
      onProgress: (pct) => { BacktestRun.updateOne({ _id: run._id }, { progressPct: pct }).catch(() => {}); },
    }).then(async (result) => {
      await BacktestRun.updateOne({ _id: run._id }, {
        status: 'completed',
        completedAt: new Date(),
        progressPct: 100,
        summary: result.summary,
        trades: result.trades,
      });
    }).catch(async (err) => {
      console.error('[backtest] run failed:', err.message);
      await BacktestRun.updateOne({ _id: run._id }, { status: 'failed', error: err.message, completedAt: new Date() }).catch(() => {});
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/* GET /api/backtest/runs — list past runs, newest first (summary only —
   trade-by-trade detail is fetched separately per-run to keep this light). */
app.get('/api/backtest/runs', verifyAdmin, async (req, res) => {
  try {
    const runs = await BacktestRun.find({}, { trades: 0 }).sort({ createdAt: -1 }).limit(50);
    res.json({ success: true, runs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/* GET /api/backtest/runs/:id — full detail for one run, including the
   complete trade list (used both for live-status polling while a run is
   still 'running', and for viewing a completed run's full results). */
app.get('/api/backtest/runs/:id', verifyAdmin, async (req, res) => {
  try {
    const run = await BacktestRun.findById(req.params.id);
    if (!run) return res.status(404).json({ success: false, error: 'Backtest run not found.' });
    res.json({ success: true, run });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/* POST /api/backtest/walkforward — same fire-and-forget pattern as /run,
   but runs the walk-forward validation engine instead of the simple full-
   history backtest. Returns a runId immediately; poll /runs/:id for status.
   Stored in the same BacktestRun collection with mode:'walkforward'. */
app.post('/api/backtest/walkforward', verifyAdmin, async (req, res) => {
  try {
    const symbolRaw = (req.body.symbol || '').trim();
    if (!symbolRaw) return res.status(400).json({ success: false, error: 'symbol is required.' });
    const timeframe   = ['15m','1h','4h','1d'].includes(req.body.timeframe) ? req.body.timeframe : '4h';
    const candleCount = Number.isFinite(parseInt(req.body.candleCount, 10)) ? parseInt(req.body.candleCount, 10) : 2000;
    const splits      = Number.isFinite(parseInt(req.body.splits, 10)) ? parseInt(req.body.splits, 10) : 4;
    const trainRatio  = Number.isFinite(parseFloat(req.body.trainRatio)) ? parseFloat(req.body.trainRatio) : 0.7;

    const run = await BacktestRun.create({
      symbol: symbolRaw.toUpperCase(), timeframe, candleCount,
      status: 'running', requestedBy: req.user?.uid || 'admin',
      mode: 'walkforward',
    });
    res.json({ success: true, runId: run._id });

    backtestEngine.runWalkForward({
      symbol: run.symbol, timeframe: run.timeframe, candleCount: run.candleCount,
      splits, trainRatio,
      onProgress: (pct) => { BacktestRun.updateOne({ _id: run._id }, { progressPct: pct }).catch(() => {}); },
    }).then(async (result) => {
      await BacktestRun.updateOne({ _id: run._id }, {
        status: 'completed', completedAt: new Date(), progressPct: 100,
        summary: {
          totalTrades: result.aggregate.totalOutTrades,
          winRate: result.aggregate.outOfSampleWR,
          profitFactor: result.aggregate.avgOutOfSamplePF,
        },
        walkForwardResult: result,
      });
    }).catch(async (err) => {
      console.error('[backtest:walkforward] failed:', err.message);
      await BacktestRun.updateOne({ _id: run._id }, { status: 'failed', error: err.message, completedAt: new Date() }).catch(() => {});
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
//  ADMIN — Settings API
// ═══════════════════════════════════════════════════════════════

/* GET /api/admin/settings */
app.get('/api/admin/settings', verifyAdmin, (req, res) => {
  res.json({
    success: true,
    settings: {
      maintenance:        globalSettings.maintenance        || false,
      maintenanceMsg:     globalSettings.maintenanceMsg     || '',
      allowRegistrations: globalSettings.allowRegistrations !== false,
      highImpactMode:     globalSettings.highImpactMode     || false,
      highImpactMsg:      globalSettings.highImpactMsg      || '',
      autoEngine:         globalSettings.autoEngine         || false,
      limitOrderExpiryHours: globalSettings.limitOrderExpiryHours || 4,
      confluenceThreshold: globalSettings.confluenceThreshold || 5,
    }
  });
});

/* PATCH /api/admin/settings — save one or more settings */
app.patch('/api/admin/settings', verifyAdmin, async (req, res) => {
  try {
    const allowed = ['maintenance','maintenanceMsg','allowRegistrations','highImpactMode','highImpactMsg','autoEngine','limitOrderExpiryHours','confluenceThreshold'];
    for (const k of allowed) {
      if (req.body[k] !== undefined) {
        globalSettings[k] = req.body[k];
        await saveSettingToDB(k, req.body[k]);
      }
    }
    if (req.body.confluenceThreshold !== undefined) {
      CONFLUENCE_THRESHOLD = parseInt(req.body.confluenceThreshold) || 5; // live-apply, no restart needed
    }
    res.json({ success: true, settings: globalSettings });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* POST /api/admin/settings (alias) */
app.post('/api/admin/settings', verifyAdmin, async (req, res) => {
  try {
    const allowed = ['maintenance','maintenanceMsg','allowRegistrations','highImpactMode','highImpactMsg','autoEngine','limitOrderExpiryHours','confluenceThreshold'];
    for (const k of allowed) {
      if (req.body[k] !== undefined) {
        globalSettings[k] = req.body[k];
        await saveSettingToDB(k, req.body[k]);
      }
    }
    if (req.body.confluenceThreshold !== undefined) {
      CONFLUENCE_THRESHOLD = parseInt(req.body.confluenceThreshold) || 5; // live-apply, no restart needed
    }
    res.json({ success: true, settings: globalSettings });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════
//  ADMIN — Reports API
// ═══════════════════════════════════════════════════════════════

/* GET /api/admin/reports */
app.get('/api/admin/reports', verifyAdmin, async (req, res) => {
  try {
    const filter = req.query.status ? { status: req.query.status } : {};
    const reports = await Report.find(filter).sort({ createdAt: -1 }).lean();
    const openReports = await Report.countDocuments({ status: 'open' });
    res.json({ success: true, data: reports, openReports });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* PATCH /api/admin/reports/:id — update report status/notes */
app.patch('/api/admin/reports/:id', verifyAdmin, async (req, res) => {
  try {
    const update = {};
    ['status','adminNote','adminReply','readByAdmin'].forEach(k => {
      if (req.body[k] !== undefined) update[k] = req.body[k];
    });
    if (req.body.status && ['resolved','dismissed'].includes(req.body.status)) {
      update.resolvedBy = req.dbUser?.email || 'admin';
      update.resolvedAt = new Date();
    }
    const report = await Report.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!report) return res.status(404).json({ success: false, error: 'Report not found' });
    res.json({ success: true, report });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* DELETE /api/admin/reports/:id */
app.delete('/api/admin/reports/:id', verifyAdmin, async (req, res) => {
  try {
    await Report.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════
//  ADMIN — Announcements API
// ═══════════════════════════════════════════════════════════════

/* GET /api/admin/announcements — list all */
app.get('/api/admin/announcements', verifyAdmin, async (req, res) => {
  try {
    const anns = await Announcement.find({}).sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: anns });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* POST /api/admin/announcements — create */
app.post('/api/admin/announcements', verifyAdmin, async (req, res) => {
  try {
    const { title, message, type, active, showFrom, showUntil } = req.body;
    if (!title || !message) return res.status(400).json({ success: false, error: 'Title and message required' });
    const ann = await Announcement.create({
      title, message,
      type:    type || 'info',
      active:  active !== false,
      showFrom: showFrom ? new Date(showFrom) : new Date(),
      showUntil: showUntil ? new Date(showUntil) : null,
      createdBy: req.dbUser?.email || 'admin',
    });
    // Broadcast to live users
    try { broadcastToAll({ type: 'announcement', data: ann }); } catch(_) {}
    res.json({ success: true, data: ann });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* PUT /api/admin/announcements/:id — update (toggle active, etc.) */
app.put('/api/admin/announcements/:id', verifyAdmin, async (req, res) => {
  try {
    const update = {};
    ['title','message','type','active','showFrom','showUntil'].forEach(k => {
      if (req.body[k] !== undefined) update[k] = req.body[k];
    });
    const ann = await Announcement.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!ann) return res.status(404).json({ success: false, error: 'Announcement not found' });
    res.json({ success: true, data: ann });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* DELETE /api/admin/announcements/:id */
app.delete('/api/admin/announcements/:id', verifyAdmin, async (req, res) => {
  try {
    await Announcement.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════
//  ADMIN — Broadcast (WebSocket only, no DB save)
// ═══════════════════════════════════════════════════════════════

/* POST /api/admin/broadcast */
app.post('/api/admin/broadcast', verifyAdmin, (req, res) => {
  try {
    const { subject, message, saveToDb } = req.body;
    if (!message) return res.status(400).json({ success: false, error: 'Message required' });
    broadcastToAll({ type: 'announcement', data: { title: subject || 'Notice', message, type: 'info', active: true } });
    res.json({ success: true, message: 'Broadcast sent.' });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════
//  ADMIN — Balance Requests API
// ═══════════════════════════════════════════════════════════════

const BR = mongoose.models.BalanceRequest || require('./models/BalanceRequest');

/* GET /api/admin/balance-requests */
app.get('/api/admin/balance-requests', verifyAdmin, async (req, res) => {
  try {
    const data    = await BR.find({}).sort({ createdAt: -1 }).lean();
    const pending = data.filter(r => r.status === 'pending').length;
    res.json({ success: true, data, pending });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* PATCH /api/admin/balance-requests/:id — approve or reject */
app.patch('/api/admin/balance-requests/:id', verifyAdmin, async (req, res) => {
  try {
    const { action, adminNote } = req.body;
    if (!['approve','reject'].includes(action))
      return res.status(400).json({ success: false, error: 'action must be approve or reject' });

    const br = await BR.findById(req.params.id);
    if (!br) return res.status(404).json({ success: false, error: 'Request not found' });

    br.status      = action === 'approve' ? 'approved' : 'rejected';
    br.adminNote   = adminNote || '';
    br.processedBy = req.dbUser?.email || 'admin';
    br.processedAt = new Date();
    await br.save();

    if (action === 'approve') {
      await PB.findOneAndUpdate(
        { uid: br.userUid },
        { balance: br.requestedAmount },
        { upsert: true }
      );
    }
    res.json({ success: true, data: br });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════
//  SIGNALS — Admin CRUD
// ═══════════════════════════════════════════════════════════════

/* POST /api/signals — admin creates a signal */
app.post('/api/signals', verifyAdmin, async (req, res) => {
  try {
    const b = req.body;
    if (!b.pair || !b.direction || !b.entry || !b.tp1 || !b.sl)
      return res.status(400).json({ success: false, error: 'pair, direction, entry, tp1, sl required' });

    // Parse leverage: accept "10x" or 10
    const lev = parseInt(String(b.leverage||10).replace(/[^0-9]/g,'')) || 10;

    const signal = await Signal.create({
      pair:      b.pair.toUpperCase().trim(),
      direction: b.direction,
      entry:     parseFloat(b.entry),
      tp1:       parseFloat(b.tp1),
      tp2:       b.tp2 ? parseFloat(b.tp2) : undefined,
      sl:        parseFloat(b.sl),
      leverage:  lev,
      timeframe: b.timeframe || '1h',
      notes:     b.notes     || '',
      score:     b.score     ? parseInt(b.score) : 0,
      plan:      b.plan      || 'free',
      active:    true,
      status:    'ACTIVE',
    });

    broadcastToAll({ type: 'new_signal', signal });
    res.json({ success: true, signal });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* PATCH /api/signals/:id — admin closes or updates a signal */
app.patch('/api/signals/:id', verifyAdmin, async (req, res) => {
  try {
    const update = {};
    ['status','active','notes','pnl','closedAt'].forEach(k => {
      if (req.body[k] !== undefined) update[k] = req.body[k];
    });
    // If closing the signal, mark active=false
    if (update.status && ['TP1_HIT','TP2_HIT','SL_HIT','CANCELLED'].includes(update.status)) {
      update.active   = false;
      update.closedAt = update.closedAt || new Date();
    }
    const signal = await Signal.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!signal) return res.status(404).json({ success: false, error: 'Signal not found' });
    broadcastToAll({ type: 'signal_update', signal });
    res.json({ success: true, signal });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ══════════════════════════════════════════════════════════════
//  ADMIN — AI Settings API
// ══════════════════════════════════════════════════════════════

/* GET /api/admin/ai-settings — get current AI config */
app.get('/api/admin/ai-settings', verifyAdmin, async (req, res) => {
  // BUG FIX: was reading globalSettings.groq_api_key directly, which is
  // stale in a multi-worker PM2 setup — an admin could save a new key on
  // one worker, reload the page, land on a DIFFERENT worker for this GET,
  // and see the OLD key/mask reflected back. Looks exactly like "it
  // didn't save" even though the DB write succeeded. Now reads the same
  // DB-backed, short-cached source used by the actual AI calls.
  const currentGeminiKey = await getEffectiveGeminiApiKey();
  const currentGroqKey   = await getEffectiveGroqApiKey();
  res.json({
    success: true,
    settings: {
      // NEW: multi-provider — each independently ON/OFF. Gemini/Cerebras
      // default ON, Groq defaults OFF (per explicit request to remove it
      // from the active path), but can be switched back on any time.
      gemini_enabled:   globalSettings.gemini_enabled   !== false,
      cerebras_enabled: globalSettings.cerebras_enabled !== false,
      groq_enabled:     globalSettings.groq_enabled     === true,

      gemini_model:      globalSettings.gemini_model      || 'gemini-2.5-flash',
      gemini_max_tokens: globalSettings.gemini_max_tokens || 2000,
      gemini_temperature: globalSettings.gemini_temperature ?? 0,
      gemini_api_key_masked: currentGeminiKey
        ? '*'.repeat(20) + currentGeminiKey.slice(-6)
        : '(not set)',
      gemini_api_key_set: !!currentGeminiKey,

      groq_model: globalSettings.groq_model || 'openai/gpt-oss-120b',
      groq_api_key_masked: currentGroqKey
        ? 'gsk_' + '*'.repeat(20) + currentGroqKey.slice(-6)
        : '(not set)',
      groq_api_key_set: !!currentGroqKey,

      cerebras_api_key_masked: globalSettings.cerebras_api_key
        ? '*'.repeat(20) + globalSettings.cerebras_api_key.slice(-6)
        : '(not set)',
      cerebras_api_key_set: !!globalSettings.cerebras_api_key,
    }
  });
});

/* POST /api/admin/ai-settings — update AI config */
app.post('/api/admin/ai-settings', verifyAdmin, async (req, res) => {
  try {
    const {
      gemini_api_key, gemini_api_key_clear, gemini_model, gemini_max_tokens, gemini_temperature, gemini_enabled,
      groq_api_key, groq_api_key_clear, groq_model, groq_enabled,
      cerebras_api_key, cerebras_api_key_clear, cerebras_enabled,
    } = req.body;

    const GEMINI_ALLOWED_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3-flash-preview'];
    if (gemini_model && !GEMINI_ALLOWED_MODELS.includes(gemini_model))
      return res.status(400).json({ success: false, error: 'Invalid Gemini model name.' });
    // BUG FIX: this whitelist was almost entirely dead models — Groq shut
    // down llama-3.3-70b-versatile and llama-3.1-8b-instant on Aug 16,
    // 2026; llama3-70b-8192/llama3-8b-8192 were deprecated back in May
    // 2025; mixtral-8x7b-32768 and gemma2-9b-it are no longer offered
    // either. Replaced with Groq's current active lineup.
    const GROQ_ALLOWED_MODELS = ['openai/gpt-oss-120b','openai/gpt-oss-20b','qwen/qwen3.6-27b'];
    if (groq_model && !GROQ_ALLOWED_MODELS.includes(groq_model))
      return res.status(400).json({ success: false, error: 'Invalid Groq model name.' });
    const maxTok = parseInt(gemini_max_tokens);
    if (maxTok && (maxTok < 100 || maxTok > 8000))
      return res.status(400).json({ success: false, error: 'max_tokens must be 100–8000.' });
    const temp = parseFloat(gemini_temperature);
    if (!isNaN(temp) && (temp < 0 || temp > 2))
      return res.status(400).json({ success: false, error: 'temperature must be 0–2.' });

    const updates = {};

    // ── Per-provider ON/OFF toggles ──
    if (gemini_enabled !== undefined)   { updates.gemini_enabled = !!gemini_enabled;     globalSettings.gemini_enabled = !!gemini_enabled;     await saveSettingToDB('gemini_enabled', !!gemini_enabled); }
    if (cerebras_enabled !== undefined) { updates.cerebras_enabled = !!cerebras_enabled; globalSettings.cerebras_enabled = !!cerebras_enabled; await saveSettingToDB('cerebras_enabled', !!cerebras_enabled); }
    if (groq_enabled !== undefined)     { updates.groq_enabled = !!groq_enabled;         globalSettings.groq_enabled = !!groq_enabled;         await saveSettingToDB('groq_enabled', !!groq_enabled); }

    // ── Gemini key (BUG FIX pattern: explicit clear, same as Groq below) ──
    if (gemini_api_key_clear === true) {
      updates.gemini_api_key = '';
      globalSettings.gemini_api_key = '';
      await saveSettingToDB('gemini_api_key', '');
      _geminiKeyCache = { key: '', ts: Date.now() };
    } else if (gemini_api_key !== undefined && gemini_api_key.trim()) {
      const k = gemini_api_key.trim();
      updates.gemini_api_key = k;
      globalSettings.gemini_api_key = k;
      await saveSettingToDB('gemini_api_key', k);
      _geminiKeyCache = { key: k, ts: Date.now() };
    }
    if (gemini_model) { updates.gemini_model=gemini_model.trim(); globalSettings.gemini_model=gemini_model.trim(); await saveSettingToDB('gemini_model',gemini_model.trim()); }
    if (gemini_max_tokens) { updates.gemini_max_tokens=maxTok; globalSettings.gemini_max_tokens=maxTok; await saveSettingToDB('gemini_max_tokens',maxTok); }
    if (!isNaN(temp) && gemini_temperature!==undefined) { updates.gemini_temperature=temp; globalSettings.gemini_temperature=temp; await saveSettingToDB('gemini_temperature',temp); }

    // ── Groq key ──
    // BUG FIX: previously there was NO way to clear a saved key — the
    // frontend only ever sent the key when the field was non-empty (an
    // empty field meant "leave unchanged"), so the UI's own "leave empty
    // to clear" instruction was impossible to act on. *_api_key_clear is
    // now an explicit, unambiguous action, separate from "field was empty".
    if (groq_api_key_clear === true) {
      updates.groq_api_key = '';
      globalSettings.groq_api_key = '';
      await saveSettingToDB('groq_api_key', '');
      _groqKeyCache = { key: '', ts: Date.now() };
    } else if (groq_api_key !== undefined && groq_api_key.trim()) {
      const k = groq_api_key.trim();
      updates.groq_api_key = k;
      globalSettings.groq_api_key = k;
      await saveSettingToDB('groq_api_key', k);
      _groqKeyCache = { key: k, ts: Date.now() };
    }
    if (groq_model) { updates.groq_model=groq_model.trim(); globalSettings.groq_model=groq_model.trim(); await saveSettingToDB('groq_model',groq_model.trim()); }

    // ── Cerebras key ──
    if (cerebras_api_key_clear === true) {
      updates.cerebras_api_key = '';
      globalSettings.cerebras_api_key = '';
      await saveSettingToDB('cerebras_api_key', '');
    } else if (cerebras_api_key !== undefined && cerebras_api_key.trim()) {
      const ck = cerebras_api_key.trim();
      updates.cerebras_api_key = ck;
      globalSettings.cerebras_api_key = ck;
      await saveSettingToDB('cerebras_api_key', ck);
    }

    console.log(`[Admin] AI settings updated by ${req.dbUser?.email}:`, Object.keys(updates).join(', '));
    res.json({ success: true, message: 'AI settings updated.', updated: Object.keys(updates) });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

/* POST /api/admin/ai-settings/test — test a provider's API key */
app.post('/api/admin/ai-settings/test', verifyAdmin, async (req, res) => {
  try {
    const provider = req.body.provider || 'gemini'; // 'gemini' | 'groq' | 'cerebras'
    if (provider === 'gemini') {
      const savedKey = await getEffectiveGeminiApiKey();
      const keyToTest = (req.body.gemini_api_key || '').trim() || savedKey || process.env.GEMINI_API_KEY;
      if (!keyToTest) return res.status(400).json({ success: false, error: 'No Gemini API key to test.' });
      const modelToTest = (req.body.gemini_model || globalSettings.gemini_model || 'gemini-2.5-flash').trim();
      const testRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelToTest}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type':'application/json', 'x-goog-api-key': keyToTest },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with OK only.' }] }], generationConfig: { maxOutputTokens: 10 } })
      });
      if (!testRes.ok) { const e=await testRes.text(); return res.json({ success:false, error:`API returned ${testRes.status}: ${e.slice(0,150)}` }); }
      const data = await testRes.json();
      const reply = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      return res.json({ success: true, message: `✅ Gemini key works! Model "${modelToTest}" responded: "${reply.slice(0,50)}"` });
    }
    if (provider === 'cerebras') {
      const keyToTest = (req.body.cerebras_api_key || '').trim() || globalSettings.cerebras_api_key || process.env.CEREBRAS_API_KEY;
      if (!keyToTest) return res.status(400).json({ success: false, error: 'No Cerebras API key to test.' });
      const testRes = await fetch('https://api.cerebras.ai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type':'application/json', 'Authorization':'Bearer '+keyToTest },
        body: JSON.stringify({ model: 'gpt-oss-120b', max_tokens: 10, temperature: 0.1, messages: [{ role:'user', content:'Reply with OK only.' }] })
      });
      if (!testRes.ok) { const e=await testRes.text(); return res.json({ success:false, error:`API returned ${testRes.status}: ${e.slice(0,150)}` }); }
      const data = await testRes.json();
      const reply = data.choices?.[0]?.message?.content || '';
      return res.json({ success: true, message: `✅ Cerebras key works! Responded: "${reply.slice(0,50)}"` });
    }
    // groq
    const savedKey = await getEffectiveGroqApiKey(); // BUG FIX: was globalSettings.groq_api_key directly — same cluster-mode staleness as the GET route above
    const keyToTest = (req.body.groq_api_key || '').trim() || savedKey || process.env.GROQ_API_KEY;
    if (!keyToTest) return res.status(400).json({ success: false, error: 'No Groq API key to test.' });
    const modelToTest = (req.body.groq_model || globalSettings.groq_model || 'openai/gpt-oss-120b').trim();
    const testRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type':'application/json', 'Authorization':'Bearer '+keyToTest },
      body: JSON.stringify({ model: modelToTest, max_tokens: 10, temperature: 0.1, messages: [{ role:'user', content:'Reply with OK only.' }] })
    });
    if (!testRes.ok) { const e=await testRes.text(); return res.json({ success:false, error:`API returned ${testRes.status}: ${e.slice(0,150)}` }); }
    const data = await testRes.json();
    const reply = data.choices?.[0]?.message?.content || '';
    res.json({ success: true, message: `✅ Groq key works! Model "${modelToTest}" responded: "${reply.slice(0,50)}"` });
  } catch(e) { res.json({ success: false, error: 'Connection error: ' + e.message }); }
});

// ── NEW: Market Memory (24/7 historical collector) — admin settings ──
app.get('/api/admin/market-memory-settings', verifyAdmin, (req, res) => {
  res.json({
    success: true,
    settings: {
      marketMemoryEnabled: !!globalSettings.marketMemoryEnabled,
      marketMemorySymbols: globalSettings.marketMemorySymbols || SETTINGS_DEFAULTS.marketMemorySymbols,
      marketMemoryIntervalMin: globalSettings.marketMemoryIntervalMin || 15,
      marketMemoryRetentionDays: globalSettings.marketMemoryRetentionDays || 30,
      marketMemoryCloudSyncEnabled: !!globalSettings.marketMemoryCloudSyncEnabled,
      marketMemoryCloudRemote: globalSettings.marketMemoryCloudRemote || '',
      liquidationTrackingEnabled: !!globalSettings.liquidationTrackingEnabled, // NEW
    },
    status: marketMemory.getStatus(),
    vercelWarning: !!process.env.VERCEL, // collector cannot run on serverless — surface this to the admin UI
  });
});

app.post('/api/admin/market-memory-settings', verifyAdmin, async (req, res) => {
  try {
    const {
      marketMemoryEnabled, marketMemorySymbols, marketMemoryIntervalMin,
      marketMemoryRetentionDays, marketMemoryCloudSyncEnabled, marketMemoryCloudRemote,
      liquidationTrackingEnabled,
    } = req.body;

    const updates = {};
    if (marketMemoryEnabled !== undefined) { updates.marketMemoryEnabled = !!marketMemoryEnabled; }
    if (marketMemorySymbols) {
      const cleaned = marketMemorySymbols.toUpperCase().replace(/[^A-Z0-9,]/g, '');
      if (!cleaned) return res.status(400).json({ success: false, error: 'symbols list is invalid.' });
      updates.marketMemorySymbols = cleaned;
    }
    if (marketMemoryIntervalMin !== undefined) {
      const v = parseInt(marketMemoryIntervalMin);
      if (!v || v < 5 || v > 240) return res.status(400).json({ success: false, error: 'interval must be 5–240 minutes.' });
      updates.marketMemoryIntervalMin = v;
    }
    if (marketMemoryRetentionDays !== undefined) {
      const v = parseInt(marketMemoryRetentionDays);
      if (!v || v < 1 || v > 365) return res.status(400).json({ success: false, error: 'retention must be 1–365 days.' });
      updates.marketMemoryRetentionDays = v;
    }
    if (marketMemoryCloudSyncEnabled !== undefined) { updates.marketMemoryCloudSyncEnabled = !!marketMemoryCloudSyncEnabled; }
    if (marketMemoryCloudRemote !== undefined) { updates.marketMemoryCloudRemote = marketMemoryCloudRemote.trim(); }
    if (liquidationTrackingEnabled !== undefined) { updates.liquidationTrackingEnabled = !!liquidationTrackingEnabled; } // NEW

    for (const [key, value] of Object.entries(updates)) {
      globalSettings[key] = value;
      await saveSettingToDB(key, value);
    }
    applyMarketMemorySettings(); // restart collector immediately with new settings

    console.log(`[Admin] Market Memory settings updated by ${req.dbUser?.email}:`, Object.keys(updates).join(', '));
    res.json({ success: true, message: 'Market Memory settings updated.', updated: Object.keys(updates), status: marketMemory.getStatus() });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// Lightweight status-only poll (admin dashboard can refresh this without resending settings)
app.get('/api/admin/market-memory-status', verifyAdmin, (req, res) => {
  res.json({ success: true, status: marketMemory.getStatus(), vercelWarning: !!process.env.VERCEL });
});

// ── NEW: Market Memory data browser (view/download/delete collected data) ──
app.get('/api/admin/market-memory-data', verifyAdmin, (req, res) => {
  try {
    const kind = req.query.kind === 'liquidations' ? 'liquidations' : 'snapshots';
    res.json({ success: true, kind, symbols: marketMemory.listDataFiles(kind) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/admin/market-memory-data/download', verifyAdmin, (req, res) => {
  try {
    const kind = req.query.kind === 'liquidations' ? 'liquidations' : 'snapshots';
    const symbol = (req.query.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!symbol) return res.status(400).json({ success: false, error: 'symbol is required.' });
    const data = marketMemory.exportSymbolData(kind, symbol);
    if (data === null) return res.status(404).json({ success: false, error: `No ${kind} data found for ${symbol}.` });
    res.setHeader('Content-Type', 'application/jsonl');
    res.setHeader('Content-Disposition', `attachment; filename="${symbol}_${kind}_${new Date().toISOString().slice(0,10)}.jsonl"`);
    res.send(data);
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/admin/market-memory-data', verifyAdmin, (req, res) => {
  try {
    const kind = req.body.kind === 'liquidations' ? 'liquidations' : 'snapshots';
    const symbol = (req.body.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!symbol) return res.status(400).json({ success: false, error: 'symbol is required.' });
    const result = marketMemory.deleteSymbolData(kind, symbol);
    console.log(`[Admin] Market Memory data deleted by ${req.dbUser?.email}: ${kind}/${symbol}`);
    res.json({ success: true, ...result });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// NEW: test the Mega/Drive connection immediately, instead of waiting for
// the once-a-day automatic sync to find out whether rclone is configured
// correctly.
app.post('/api/admin/market-memory-cloud-test', verifyAdmin, async (req, res) => {
  try {
    if (!globalSettings.marketMemoryCloudRemote) return res.status(400).json({ success: false, error: 'No remote name configured — set one in the Market Memory panel first.' });
    const result = await marketMemory.syncToCloud(globalSettings.marketMemoryCloudRemote);
    if (result.ok) res.json({ success: true, message: `Connected — synced to remote "${globalSettings.marketMemoryCloudRemote}" successfully.` });
    else res.status(400).json({ success: false, error: result.error || 'rclone sync failed — check the remote is configured on the VPS (rclone config) and the name matches exactly.' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── HTTP Server + WebSocket ───────────────────────────────────
const PORT   = process.env.PORT || 3000;
const server = require('http').createServer(app);

// Client tracking
const clients = new Map(); // uid -> Set of ws connections
let wss = null;

function broadcastToAll(data) {
  if (!wss) {
    // Vercel: persist event to MongoDB → clients poll /api/events
    try { Event.create({ data, uid: null }).catch(() => {}); } catch (_) {}
    return;
  }
  const msg = JSON.stringify(data);
  wss.clients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  });
}

function broadcastToUser(uid, data) {
  if (!wss) {
    try { Event.create({ data, uid }).catch(() => {}); } catch (_) {}
    return;
  }
  const msg = JSON.stringify(data);
  const userClients = clients.get(uid);
  if (!userClients) return;
  userClients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  });
}

// WebSocket server — only on VPS (Vercel serverless does not support persistent WS)
if (!process.env.VERCEL) {
  const { WebSocketServer } = require('ws');
  wss = new WebSocketServer({ server });

  wss.on('connection', async (ws, req) => {
    let uid = null;
    console.log('Auth WS. Total:', wss.clients.size);

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'auth' && msg.token) {
          try {
            const decoded = await admin.auth().verifyIdToken(msg.token);
            uid = decoded.uid;
            if (!clients.has(uid)) clients.set(uid, new Set());
            clients.get(uid).add(ws);
            ws.send(JSON.stringify({ type: 'auth_ok', uid }));
          } catch (e) {
            ws.send(JSON.stringify({ type: 'auth_error', error: e.message }));
          }
        }
      } catch (_) {}
    });

    ws.on('close', () => {
      console.log('WS disc. Total:', wss.clients.size);
      if (uid && clients.has(uid)) {
        clients.get(uid).delete(ws);
        if (clients.get(uid).size === 0) clients.delete(uid);
      }
    });

    ws.on('error', () => {
      console.log('Unauth WS. Total:', wss.clients.size);
    });
  });
}

// ── Auto TP/SL Check Engine ──────────────────────────────────────────────────
let _tpslRunning = false; // concurrency lock — prevents double-trigger if a cycle takes >30s

// VERIFIED BUG FIX ("Wick Miss"): getLivePrice() only returns the single
// last-trade price at poll time. If price wicks through a TP/SL level and
// back within the ~30s between polls, a ticker-only check misses it
// entirely — profitable trades were being recorded as losses. Fix: fetch
// FRESH (uncached, on purpose) 1m candles per symbol every cycle and use
// their high/low, not just the ticker. limit=20 covers the same call
// used for the break-even buffer below (Fix for BUG #4) — one API call
// serves both purposes.
const toMs = (v) => { if (!v) return null; const t = new Date(v).getTime(); return Number.isFinite(t) ? t : null; };
const roundFee = (notionalClosed) => notionalClosed * TAKER_FEE_RATE * 2; // entry + exit, taker both sides

async function getRecentHighLowRange(symbol) {
  try {
    const fr = await fetchWithTimeout(`https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=1m&limit=60`, { timeoutMs: 8000 });
    let d = null;
    if (fr.ok) { const j = await fr.json(); if (Array.isArray(j) && j.length) d = j; }
    if (!d) {
      const sr = await fetchWithTimeout(`https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1m&limit=60`, { timeoutMs: 8000 });
      if (sr.ok) { const j = await sr.json(); if (Array.isArray(j) && j.length) d = j; }
    }
    if (!d) return null;
    const candles = d.map(k => ({ t: k[0], h: parseFloat(k[2]), l: parseFloat(k[3]) }));
    const tail = d.slice(-20);
    const avgRange = tail.reduce((sum, k) => sum + (parseFloat(k[2]) - parseFloat(k[3])), 0) / tail.length;
    return { candles, avgRange, lastClose: parseFloat(d[d.length - 1][4]) };
  } catch (_) { return null; }
}

// High/low of the 1-minute candles that started AFTER `sinceMs` (next full minute, so a candle
// that began before the fill/TP1 moment can never trigger a stop or target for this trade).
// FIX: the old code used the last 3 candles for every trade regardless of when it opened, so a
// fresh trade could be stopped out / filled by a wick from BEFORE it existed.
function hiLoSince(range, sinceMs, price) {
  let hi = price, lo = price;
  if (!range) return { hi, lo };
  const from = Math.ceil((sinceMs || 0) / 60000) * 60000;
  for (const c of range.candles) {
    if (c.t < from) continue;
    if (c.h > hi) hi = c.h;
    if (c.l < lo) lo = c.l;
  }
  return { hi, lo };
}

async function runTPSLCheck() {
  if (_tpslRunning) return; // skip if previous cycle still running
  _tpslRunning = true;
  try {
    const openTrades = await PT.find({
      status: { $in: ['OPEN', 'TP1_HIT', 'PENDING_LONG', 'PENDING_SHORT'] }
    });
    if (!openTrades.length) return;

    const uniqueSymbols = [...new Set(
      openTrades.map(t => normalizePair(t.pair || t.symbol)).filter(Boolean)
    )];
    const priceMap = {};
    const rangeMap = {};
    await Promise.all(uniqueSymbols.map(async sym => {
      try { const p = await getLivePrice(sym); if (p) priceMap[sym] = p; } catch(_) {}
      try { const r = await getRecentHighLowRange(sym); if (r) rangeMap[sym] = r; } catch(_) {}
    }));

    for (const trade of openTrades) {
      try {
        const symbol = normalizePair(trade.pair || trade.symbol);
        if (!symbol) continue;
        const price = priceMap[symbol];
        if (!price) continue;
        const range = rangeMap[symbol];
        const nowMs = Date.now();

        const isLong = trade.direction === 'LONG';
        const entry  = trade.entryPrice || trade.entry;
        const size     = trade.remainingSize || trade.size || trade.amount || 0; // margin still at risk
        const lev      = trade.leverage || 1;
        const notional = size * lev;
        const gross    = (px, n) => isLong ? (px - entry) / entry * n : (entry - px) / entry * n;

        // Atomic state transition: only ONE worker/instance can move a trade out of `fromStatus`.
        // (Prevents the double balance-credit that happened when two engines / two instances ran at once.)
        const claim = (fromStatus, patch) => PT.findOneAndUpdate({ _id: trade._id, status: fromStatus }, patch, { new: false });

        // ── PENDING limit orders: expiry, then fill ───────────────────────
        if (['PENDING_LONG', 'PENDING_SHORT'].includes(trade.status)) {
          const expiryHours = globalSettings.limitOrderExpiryHours || 4;
          const placedMs = toMs(trade.openedAt) || toMs(trade.openTime) || nowMs;
          if (nowMs - placedMs > expiryHours * 60 * 60 * 1000) {
            const ok = await claim(trade.status, { status: 'CANCELLED', closedAt: new Date(), closeTime: new Date().toISOString() });
            if (ok) await PB.findOneAndUpdate({ uid: trade.uid }, { $inc: { balance: size } }, { upsert: true });
            continue;
          }
          const { hi, lo } = hiLoSince(range, placedMs, price);
          const filled = trade.status === 'PENDING_LONG' ? lo <= trade.triggerPrice : hi >= trade.triggerPrice;
          if (filled) await claim(trade.status, { status: 'OPEN', fillTime: new Date().toISOString(), filledAt: new Date() });
          continue;
        }
        if (!['OPEN','TP1_HIT'].includes(trade.status)) continue;

        const isTp1State = trade.status === 'TP1_HIT';
        const fillMs = toMs(trade.filledAt) || toMs(trade.fillTime) || toMs(trade.openedAt) || toMs(trade.openTime) || nowMs;
        // After TP1 only candles AFTER the TP1 moment may trigger the (new) stop / TP2.
        const sinceMs = isTp1State
          ? (toMs(trade.tp1HitAt) || toMs(trade.tp1HitTime) || toMs(trade.updatedAt) || fillMs)
          : fillMs;
        const { hi, lo } = hiLoSince(range, sinceMs, price);

        const sl  = trade.currentSl || trade.sl;
        const tp1 = trade.tp1;
        const tp2 = trade.tp2;
        const liq = trade.liqPrice;
        const slHit  = !!sl  && (isLong ? lo <= sl  : hi >= sl);
        const liqHit = !!liq && (isLong ? lo <= liq : hi >= liq);
        const tp1Hit = !isTp1State && !!tp1 && (isLong ? hi >= tp1 : lo <= tp1);
        const tp2Hit = !!tp2 && (isLong ? hi >= tp2 : lo <= tp2);
        const f = TP1_CLOSE_FRACTION;

        // Final close of whatever margin is still open. Total pnl = remainder + (already banked tp1Pnl).
        const finalize = async (closePx, remainderPnl, reason) => {
          const totalPnl = remainderPnl + (trade.tp1Pnl || 0);
          const base = trade.size || trade.amount || size || 1;
          const ok = await claim(trade.status, {
            status: 'CLOSED', closePrice: closePx, closedAt: new Date(), closeTime: new Date().toISOString(),
            pnl: totalPnl, totalPnl, roe: totalPnl / base * 100, totalRoe: totalPnl / base * 100, closeReason: reason,
          });
          if (!ok) return;
          // never credit back more than margin + pnl, and never negative
          await PB.findOneAndUpdate({ uid: trade.uid }, { $inc: { balance: Math.max(0, size + remainderPnl) } }, { upsert: true });
        };

        // Priority is deliberately PESSIMISTIC when several levels sit inside the same window:
        // liquidation / stop-loss first, then targets. (Old order checked TP first, which
        // inflated paper win-rates.)
        const slBeyondLiq = !sl || (isLong ? sl <= liq : sl >= liq);
        if (liqHit && (!slHit || slBeyondLiq)) {
          await finalize(liq, -size, 'LIQUIDATED'); // whole remaining margin is lost
          continue;
        }
        if (slHit) {
          await finalize(sl, gross(sl, notional) - roundFee(notional), isTp1State ? 'SL_AFTER_TP1' : 'SL');
          continue;
        }

        if (tp1Hit) {
          const closeNotional = notional * f;
          const tp1Gross = gross(tp1, closeNotional);
          const tp1Pnl = tp1Gross - roundFee(closeNotional);
          if (tp2Hit) {
            // TP1 and TP2 both traded inside the same window — settle both legs now
            // (otherwise the TP2 touch would be lost once we move to TP1_HIT state).
            const restNotional = notional - closeNotional;
            const restPnl = gross(tp2, restNotional) - roundFee(restNotional);
            await finalize(tp2, tp1Pnl + restPnl, 'TP2');
            continue;
          }
          // Break-even stop with an ATR noise buffer, but never wider than 0.5R so that
          // (banked TP1 profit) + (worst-case remainder loss) stays >= 0 before fees.
          const R = Math.abs(entry - (trade.sl || entry)) || Math.abs(tp1 - entry) / 1.5;
          const rawBuf = trade.entryAtr ? trade.entryAtr * 0.5 : range ? range.avgRange * 0.5 : entry * 0.0015;
          const beBuffer = Math.min(rawBuf, R * 0.5);
          const bufferedBE = isLong ? entry - beBuffer : entry + beBuffer;
          const ok = await claim('OPEN', {
            status: 'TP1_HIT', tp1HitPrice: tp1, tp1Pnl, tp1HitAt: new Date(), tp1HitTime: new Date().toISOString(),
            currentSl: bufferedBE, beActive: true, remainingSize: size * (1 - f),
          });
          if (ok) await PB.findOneAndUpdate({ uid: trade.uid }, { $inc: { balance: size * f + tp1Pnl } }, { upsert: true });
          continue;
        }

        if (isTp1State && tp2Hit) {
          await finalize(tp2, gross(tp2, notional) - roundFee(notional), 'TP2');
          continue;
        }

        // ── Trailing SL (TP1_HIT only) — RATCHET ONLY. ───────────────────
        // FIX: the old formula max(entry, anchor - offset) overwrote the buffered break-even with an
        // exact-entry stop 30s after TP1 (undoing the "Strict Break-Even" fix) and trailed so tightly
        // (0.75R) that runners were killed before TP2. Now: trail 1.5R behind the best price and only
        // move the stop when that locks profit above entry and is better than the current stop.
        if (isTp1State) {
          const R = Math.abs(entry - (trade.sl || entry)) || Math.abs((tp1 || entry) - entry) / 1.5;
          const trailOffset = R * 1.5;
          const anchor = isLong ? hi : lo;
          const cand = isLong ? anchor - trailOffset : anchor + trailOffset;
          const cur = trade.currentSl;
          const better = isLong ? (cand > entry && cand > cur) : (cand < entry && cand < cur);
          if (better) await PT.findByIdAndUpdate(trade._id, { currentSl: cand, trailOffset });
        }
      } catch(e) { console.error('TPSLCheck trade error:', e.message); }
    }
  } catch(e) { console.error('runTPSLCheck error:', e.message); }
  finally { _tpslRunning = false; } // always release lock
}

// On Vercel there is no setInterval and vercel.json has no cron, so nothing ever ran server-side
// (only the browser tab did, using ticker price and wrong units). The trade list endpoints now
// trigger a throttled engine run, so trades are managed whenever anyone loads/polls them.
let _lastTpslRun = 0;
async function maybeRunTPSL() {
  if (Date.now() - _lastTpslRun < 15000) return;
  _lastTpslRun = Date.now();
  try { await runTPSLCheck(); } catch (_) {}
}

// ── Polling endpoints (WebSocket polyfill for Vercel) ────────

// Ticker symbols for live prices
const TICKER_SYMS = ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT'];
let _tickerCache = { data: null, ts: 0 };

// GET /api/market/prices — live prices (used by ws-polyfill.js every 5s)
app.get('/api/market/prices', async (req, res) => {
  try {
    if (_tickerCache.data && Date.now() - _tickerCache.ts < 5000) {
      return res.json(_tickerCache.data);
    }
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch('https://api.binance.com/api/v3/ticker/24hr', { signal: ctrl.signal });
    if (!r.ok) throw new Error('Binance error');
    const all = await r.json();
    const ticker = all
      .filter(c => TICKER_SYMS.includes(c.symbol))
      .map(c => ({ symbol: c.symbol, price: parseFloat(c.lastPrice), change: parseFloat(c.priceChangePercent) }));
    const response = { type: 'market_update', ticker };
    _tickerCache = { data: response, ts: Date.now() };
    res.json(response);
  } catch (e) {
    res.json({ type: 'market_update', ticker: [] });
  }
});

// GET /api/events — event queue for ws-polyfill.js (replaces WebSocket push)
// Optional auth: no token = public events only; with token = public + user events
app.get('/api/events', async (req, res) => {
  try {
    const since = req.query.since ? new Date(parseInt(req.query.since)) : new Date(Date.now() - 10000);
    let uid = null;
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (token) {
      try { const d = await admin.auth().verifyIdToken(token); uid = d.uid; } catch (_) {}
    }
    const query = { ts: { $gt: since }, $or: [{ uid: null }, ...(uid ? [{ uid }] : [])] };
    const events = await Event.find(query).sort({ ts: 1 }).limit(100).lean();
    res.json({ events: events.map(e => e.data), ts: Date.now() });
  } catch (e) {
    res.json({ events: [], ts: Date.now() });
  }
});

// ── Cron endpoint — triggered by Vercel Cron or any external scheduler ──
app.get('/api/cron/tpsl-check', async (req, res) => {
  const auth = (req.headers.authorization || '').replace('Bearer ', '');
  if (process.env.CRON_SECRET && auth !== process.env.CRON_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  try { await runTPSLCheck(); res.json({ success: true, ts: new Date() }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/cron/tpsl-check', async (req, res) => {
  const secret = req.headers['x-cron-secret'];
  if (process.env.CRON_SECRET && secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    await runTPSLCheck();
    res.json({ success: true, ts: new Date() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

if (!process.env.VERCEL) {
  // VPS: run background engine + start HTTP server
  setInterval(runTPSLCheck, 30000);
  console.log('⚡ Auto TP/SL engine started');

  server.listen(PORT, () => {
    console.log(`🚀  Server running on port ${PORT}`);
  });
}

// Export Express app for Vercel serverless
module.exports = app;
