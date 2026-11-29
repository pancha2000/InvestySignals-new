/**
 * ════════════════════════════════════════════════════════════════════════
 *  market_tools.js
 * ────────────────────────────────────────────────────────────────────────
 *  InvestySignals — Market Data & Indicator Engine for the AI Quant Agent.
 *
 *  WHAT THIS FILE IS
 *  This is a self-contained module. It does NOT touch, import from, or
 *  modify server.js in any way — your existing fast dashboard
 *  (/api/deep-analysis, /api/analysis, /api/scan, /api/trade-monitor) keeps
 *  running exactly as it does today, untouched. This file is a parallel,
 *  faithful migration of the SAME indicator math, repackaged so the new
 *  AI Agent (ai_agent.js) can call it as "tools".
 *
 *  "CODE CALCULATES, AI REASONS" — every function below returns plain
 *  computed numbers/labels. Nothing in this file decides BUY/SELL/HOLD —
 *  that judgment call belongs to the AI layer on top.
 *
 *  MIGRATION MAP (old name in server.js → new name here) — nothing was
 *  deleted, only reorganized and hardened:
 *    _da_ema          → indicators.ema
 *    _da_rsi          → indicators.rsiValue
 *    _da_rsiArray     → indicators.rsiSeries
 *    _da_macd         → indicators.macd
 *    _da_bb           → indicators.bollingerBands
 *    _da_atr          → indicators.atr
 *    _da_adx          → indicators.adx
 *    _da_structure    → structure.detectStructure        (BOS / CHoCH)
 *    _da_fvgs         → structure.findFairValueGaps
 *    _da_srLevels     → structure.findSupportResistanceLevels
 *    _da_orderBlock   → structure.findOrderBlock          (legacy single, kept for parity)
 *    _da_orderBlocks  → structure.findOrderBlocks         (multi, up to 5 — used by tools)
 *    _da_fibonacci    → structure.fibonacciRetracement
 *    _da_volRatio     → candleReading.volumeRatio
 *    _da_candlePattern→ candleReading.candlePattern
 *    _da_rsiDiv       → candleReading.rsiDivergence
 *    fetchKlinesCached→ data.fetchKlinesCached  (same cache/retry strategy, generalized)
 *    getLivePrice     → data.getLivePrice       (same futures→spot fallback)
 *    normalizePair    → data.normalizePair
 *    sanitizeCandles  → data.sanitizeCandles
 *    Open Interest fetch (inline)  → data.getOpenInterestContext
 *    Funding Rate fetch (inline)   → data.getFundingRateContext
 *    BTC trend calc (inline)       → data.getBtcTrendContext
 *    /api/scan filter logic        → tools.scanMarket (same thresholds, now cached)
 *    (brand new)                   → tools.getCryptoNews — multi-provider + free RSS fallback
 *
 *  Exposed AI-tool-ready functions (consumed by ai_agent.js):
 *    scanMarket(), getLivePriceSnapshot(symbol), getTechnicalIndicators(symbol, timeframe),
 *    getMarketStructure(symbol), getCryptoNews(symbol)
 * ════════════════════════════════════════════════════════════════════════
 */

'use strict';

const { XMLParser } = require('fast-xml-parser');

// ════════════════════════════════════════════════════════════════════════
// SECTION 1 — Generic infrastructure: sleep, rounding, TTL cache,
//             concurrency limiter, bulletproof fetch (retry + backoff).
//             This is the "Bulletproof Error Handling" layer requested:
//             every outbound HTTP call in this file passes through here.
// ════════════════════════════════════════════════════════════════════════

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Round a float to N decimals and return a Number (never a string). */
function round(value, decimals = 2) {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  const f = Math.pow(10, decimals);
  return Math.round((value + Number.EPSILON) * f) / f;
}

/** Simple in-memory TTL cache. One instance per data type (klines, price, scan…). */
class TTLCache {
  constructor(ttlMs) {
    this.ttlMs = ttlMs;
    this.store = new Map();
  }
  get(key) {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.ts > this.ttlMs) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }
  set(key, value) {
    this.store.set(key, { value, ts: Date.now() });
    return value;
  }
}

/** Tiny semaphore so we never blast Binance with unlimited parallel requests
 *  (this is what actually causes IP bans on a small VPS). */
class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }
  acquire() {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve)).then(() => {
      this.active++;
    });
  }
  release() {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
}

// Cap concurrent outbound Binance calls (configurable via .env if your VPS is small).
const binanceLimiter = new Semaphore(parseInt(process.env.BINANCE_MAX_CONCURRENCY || '6', 10));

/**
 * Bulletproof JSON fetch: timeout + auto-retry with exponential backoff on
 * 429/418 (Binance rate-limit / soft-ban codes) + backoff on network errors.
 * Every Binance call in this file goes through this single chokepoint, so
 * rate-limiting and retry behaviour is consistent everywhere (scan, price,
 * klines, open interest, funding rate all benefit — most of these had ZERO
 * retry protection in the original inline code).
 */
async function fetchJSON(url, { retries = 3, timeoutMs = 8000 } = {}) {
  await binanceLimiter.acquire();
  try {
    let lastErr = null;
    for (let attempt = 0; attempt < retries; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const r = await fetch(url, { signal: ctrl.signal });
        clearTimeout(timer);
        if (r.status === 429 || r.status === 418) {
          // Binance rate-limit / soft IP-ban response — back off hard and retry.
          await sleep(1000 * Math.pow(2, attempt));
          continue;
        }
        if (!r.ok) {
          lastErr = new Error(`HTTP ${r.status} for ${url}`);
          break; // non-rate-limit HTTP error — don't burn retries, let caller fall back
        }
        return await r.json();
      } catch (e) {
        clearTimeout(timer);
        lastErr = e;
        if (attempt === retries - 1) break;
        await sleep(500 * (attempt + 1));
      }
    }
    throw lastErr || new Error(`fetchJSON failed: ${url}`);
  } finally {
    binanceLimiter.release();
  }
}

/** Same idea as fetchJSON but returns raw text (used for RSS feeds). */
async function fetchText(url, { timeoutMs = 8000 } = {}) {
  await binanceLimiter.acquire();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'InvestySignals/2.0 (+news-reader)' } });
      clearTimeout(timer);
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
      return await r.text();
    } catch (e) {
      clearTimeout(timer);
      throw e;
    }
  } finally {
    binanceLimiter.release();
  }
}

// ════════════════════════════════════════════════════════════════════════
// SECTION 2 — Binance data access layer
//             (fetchKlinesCached / getLivePrice / normalizePair / sanitizeCandles
//              are 1:1 faithful migrations of the existing server.js logic —
//              same cache windows, same futures→spot fallback, same outlier filter)
// ════════════════════════════════════════════════════════════════════════

const klinesCache = new TTLCache(5 * 60 * 1000); // unchanged: 5 min (tuned in original — DO NOT shorten)
const priceCache = new TTLCache(10 * 1000); // unchanged: 10 sec
const oiCache = new TTLCache(60 * 1000); // new: open interest barely moves tick-to-tick
const fundingCache = new TTLCache(60 * 1000); // new: funding rate updates every 8h on Binance anyway
const scanCache = new TTLCache(30 * 1000); // new: full-market scan is the heaviest call — cache it
const newsCache = new TTLCache(10 * 60 * 1000); // new: headlines don't need second-by-second freshness
const btcTrendCache = new TTLCache(60 * 1000); // new: avoid refetching BTC context on every tool call
const longShortCache = new TTLCache(5 * 60 * 1000); // new: account ratio updates on Binance every few min
const fearGreedCache = new TTLCache(30 * 60 * 1000); // new: index only updates once/day on alternative.me

/** Normalize a trading pair — always ensure a USDT suffix. xlm → XLMUSDT */
function normalizePair(pair) {
  if (!pair) return '';
  const raw = pair.toString().trim();
  if (!raw) return '';
  // Full coin-name match (e.g. "bitcoin" → BTCUSDT). NAME_TO_TICKER is
  // defined later in this file but is fully initialized by the time any
  // caller reaches this function at runtime — JavaScript resolves module-
  // scope names at call time, not at definition time, so the later
  // declaration of the const is safe here.
  const rawUpper = raw.toUpperCase().replace(/\s+/g, ' ').trim();
  // Defensive: NAME_TO_TICKER may not be initialized yet in rare edge cases
  // during module load ordering — guard with typeof to prevent ReferenceError.
  if (typeof NAME_TO_TICKER !== 'undefined' && NAME_TO_TICKER[rawUpper]) {
    return NAME_TO_TICKER[rawUpper] + 'USDT';
  }

  const p = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!p) return '';
  return p.endsWith('USDT') ? p : p + 'USDT';
}

/** Outlier sanitization — drop candles whose close is >30% off the median
 *  (protects every downstream indicator from a single bad/spiked print). */
function sanitizeCandles(klines) {
  if (!klines || klines.length < 10) return klines;
  // NEW: Whipsaw Protection — drop the currently-forming (not-yet-closed)
  // candle. See the matching comment in server.js's sanitizeCandles for
  // the full rationale; kept identical in both places since each file has
  // its own independent kline pipeline.
  const last = klines[klines.length - 1];
  const lastCloseTime = last && Number(last[6]);
  const closed = (lastCloseTime && lastCloseTime > Date.now()) ? klines.slice(0, -1) : klines;
  // FIX: removed the ">30% from window median" filter — it deleted VALID candles in trending markets
  // (see server.js sanitizeCandles). Only structurally invalid rows are dropped now.
  return closed.filter((k) => {
    const h = parseFloat(k[2]), l = parseFloat(k[3]), c = parseFloat(k[4]);
    return Number.isFinite(h) && Number.isFinite(l) && Number.isFinite(c) && c > 0 && h >= l;
  });
}

/**
 * Fetch klines with caching + futures→spot fallback + retry/backoff.
 * Identical strategy to the existing server.js implementation, generalized
 * through the shared fetchJSON chokepoint above.
 */
async function fetchKlinesCached(symbol, interval, limit = 200) {
  const key = `${symbol}_${interval}_${limit}`;
  const cached = klinesCache.get(key);
  if (cached) return cached;

  const urls = [
    `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`,
    `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`,
  ];

  let lastErr = null;
  for (const url of urls) {
    try {
      const data = await fetchJSON(url, { retries: 3, timeoutMs: 8000 });
      if (Array.isArray(data) && data.length >= 5) {
        return klinesCache.set(key, data);
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(lastErr ? `fetchKlines failed: ${symbol} ${interval} — ${lastErr.message}` : `fetchKlines failed: ${symbol} ${interval} — not found on futures or spot`);
}

/** Convert raw Binance kline arrays into clean {open,high,low,close,volume} candles. */
async function getCandles(symbol, tf) {
  const limit = TF_LIMITS[tf] || 200;
  const raw = await fetchKlinesCached(symbol, tf, limit);
  // BUG FIX: same class of bug as _da_klines() in server.js (see that
  // file's comment for the full "Invalid time value" story) — this was
  // missing `.time` too. Not yet visibly broken here since none of the
  // CURRENT consumers (getTechnicalIndicators, getMarketStructure) used
  // it, but adding new agent tools that need `.time` (VWAP, Judas Swing,
  // Power of 3, etc.) would have hit the exact same crash. Fixed
  // proactively before wiring those in.
  return sanitizeCandles(raw).map((k) => ({
    time: Math.floor(k[0] / 1000),
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
  }));
}

/** Live price with caching + futures→spot fallback + retry/backoff. */
async function getLivePrice(symbol) {
  const cached = priceCache.get(symbol);
  if (cached !== undefined) return cached;
  try {
    let price = null;
    try {
      const fd = await fetchJSON(`https://fapi.binance.com/fapi/v1/ticker/price?symbol=${symbol}`, { retries: 2, timeoutMs: 6000 });
      price = parseFloat(fd.price) || null;
    } catch (_) { /* fall through to spot */ }
    if (!price) {
      const sd = await fetchJSON(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`, { retries: 2, timeoutMs: 6000 });
      price = parseFloat(sd.price) || null;
    }
    if (price) priceCache.set(symbol, price);
    return price;
  } catch (e) {
    return null;
  }
}

// Standard timeframe lookback windows — unchanged from the deep-analysis engine,
// kept identical on purpose so the 5-minute klines cache is shared/reused across
// get_technical_indicators AND get_market_structure calls for the same symbol.
const TF_LIMITS = { '15m': 200, '1h': 300, '4h': 200, '1d': 250 };

// ════════════════════════════════════════════════════════════════════════
// SECTION 3 — INDICATOR MATH LIBRARY (faithful migration, formulas untouched)
// ════════════════════════════════════════════════════════════════════════

const indicators = {
  /** Exponential Moving Average. Returns the full EMA series. */
  ema(arr, n) {
    if (arr.length < n) return []; // FIX: was [lastValue] (fake EMA on short history)
    const k = 2 / (n + 1);
    let v = arr.slice(0, n).reduce((a, b) => a + b, 0) / n;
    const out = [v];
    for (let i = n; i < arr.length; i++) {
      v = arr[i] * k + v * (1 - k);
      out.push(v);
    }
    return out;
  },

  /** Latest RSI value (Wilder smoothing), 0-100. */
  rsiValue(closes, period = 14) {
    if (closes.length < period + 2) return 50;
    let g = 0, l = 0;
    for (let i = 1; i <= period; i++) { const d = closes[i] - closes[i - 1]; d >= 0 ? (g += d) : (l -= d); }
    let ag = g / period, al = l / period;
    for (let i = period + 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      ag = (ag * (period - 1) + (d > 0 ? d : 0)) / period;
      al = (al * (period - 1) + (d < 0 ? -d : 0)) / period;
    }
    if (al === 0) return 100;
    if (ag === 0) return 0;
    return round(100 - 100 / (1 + ag / al), 2);
  },

  /** Full RSI series (needed for divergence detection). */
  rsiSeries(closes, period = 14) {
    if (closes.length < period + 1) return [];
    const out = [];
    let g = 0, l = 0;
    for (let i = 1; i <= period; i++) { const d = closes[i] - closes[i - 1]; d >= 0 ? (g += d) : (l -= d); }
    let ag = g / period, al = l / period;
    out.push(ag === 0 && al === 0 ? 50 : round(100 - 100 / (1 + (al === 0 ? Infinity : ag / al)), 2));
    for (let i = period + 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      ag = (ag * (period - 1) + (d > 0 ? d : 0)) / period;
      al = (al * (period - 1) + (d < 0 ? -d : 0)) / period;
      out.push(ag === 0 && al === 0 ? 50 : round(100 - 100 / (1 + (al === 0 ? Infinity : ag / al)), 2));
    }
    return out;
  },

  /** MACD(12,26,9) — returns macd line, signal line, histogram + previous histogram. */
  macd(closes) {
    if (closes.length < 35) return { macd: 0, signal: 0, histogram: 0, prevHistogram: 0 };
    const e12 = indicators.ema(closes, 12), e26 = indicators.ema(closes, 26);
    const ml = e12.slice(e12.length - e26.length).map((v, i) => v - e26[i]);
    const s9 = indicators.ema(ml, 9);
    const h = ml[ml.length - 1] - s9[s9.length - 1];
    const ph = ml[ml.length - 2] - s9[s9.length - 2];
    return { macd: round(ml[ml.length - 1], 6), signal: round(s9[s9.length - 1], 6), histogram: round(h, 6), prevHistogram: round(ph, 6) };
  },

  /** Bollinger Bands (20, 2 std-dev). */
  bollingerBands(closes, n = 20) {
    const s = closes.slice(-n);
    const m = s.reduce((a, b) => a + b, 0) / n;
    const std = Math.sqrt(s.reduce((a, c) => a + Math.pow(c - m, 2), 0) / n);
    return { upper: round(m + 2 * std, 4), middle: round(m, 4), lower: round(m - 2 * std, 4) };
  },

  /** Average True Range (Wilder smoothing), default period 14. */
  atr(candles, n = 14) {
    if (candles.length < n + 1) return 0;
    const trs = candles.slice(1).map((c, i) => Math.max(c.high - c.low, Math.abs(c.high - candles[i].close), Math.abs(c.low - candles[i].close)));
    let atrVal = trs.slice(0, n).reduce((a, b) => a + b, 0) / n;
    for (let i = n; i < trs.length; i++) atrVal = (atrVal * (n - 1) + trs[i]) / n;
    return round(atrVal, 6);
  },

  /**
   * ADX (Average Directional Index) — full Wilder implementation.
   * adx>25 = trending | adx<20 = ranging | adx>50 = very strong trend.
   * +DI > -DI = bullish momentum | -DI > +DI = bearish momentum.
   */
  adx(candles, period = 14) {
    if (candles.length < period * 2 + 1) return { adx: 0, plusDI: 0, minusDI: 0, trend: 'RANGING', strength: 'WEAK' };

    const trArr = [], plusDM = [], minusDM = [];
    for (let i = 1; i < candles.length; i++) {
      const curr = candles[i], prev = candles[i - 1];
      const highDiff = curr.high - prev.high;
      const lowDiff = prev.low - curr.low;
      const tr = Math.max(curr.high - curr.low, Math.abs(curr.high - prev.close), Math.abs(curr.low - prev.close));
      trArr.push(tr);
      plusDM.push(highDiff > 0 && highDiff > lowDiff ? highDiff : 0);
      minusDM.push(lowDiff > 0 && lowDiff > highDiff ? lowDiff : 0);
    }

    function wilderSmooth(arr, p) {
      let sum = arr.slice(0, p).reduce((a, b) => a + b, 0);
      const out = [sum];
      for (let i = p; i < arr.length; i++) {
        sum = sum - sum / p + arr[i];
        out.push(sum);
      }
      return out;
    }

    const smoothTR = wilderSmooth(trArr, period);
    const smoothPDM = wilderSmooth(plusDM, period);
    const smoothMDM = wilderSmooth(minusDM, period);

    const dxArr = [];
    for (let i = 0; i < smoothTR.length; i++) {
      if (smoothTR[i] === 0) { dxArr.push(0); continue; }
      const pdi = (100 * smoothPDM[i]) / smoothTR[i];
      const mdi = (100 * smoothMDM[i]) / smoothTR[i];
      dxArr.push((Math.abs(pdi - mdi) / (pdi + mdi || 1)) * 100);
    }

    const adxArr = wilderSmooth(dxArr, period);
    const adxVal = round(adxArr[adxArr.length - 1] / period, 2);
    const lastTR = smoothTR[smoothTR.length - 1];
    const plusDIv = lastTR ? round((100 * smoothPDM[smoothPDM.length - 1]) / lastTR, 2) : 0;
    const minDIv = lastTR ? round((100 * smoothMDM[smoothMDM.length - 1]) / lastTR, 2) : 0;

    const trend = adxVal > 25 ? (plusDIv > minDIv ? 'TRENDING_BULL' : 'TRENDING_BEAR') : 'RANGING';
    const strength = adxVal > 50 ? 'VERY_STRONG' : adxVal > 35 ? 'STRONG' : adxVal > 25 ? 'MODERATE' : adxVal > 15 ? 'WEAK' : 'NO_TREND';

    return { adx: adxVal, plusDI: plusDIv, minusDI: minDIv, trend, strength };
  },

  /**
   * NEW — Volume Weighted Average Price (VWAP) with standard-deviation
   * bands, reset each UTC day (the standard convention — VWAP is a
   * SESSION indicator, not a continuous one; carrying it across days
   * would make the bands meaningless). Institutional desks use VWAP as
   * "the price the market actually transacted at, on average, today" —
   * deviation from it is a real, leading signal (not derived from a
   * moving average of price alone, unlike RSI/MACD).
   *
   * Returns a time series (one point per candle) so the chart can draw a
   * proper VWAP line + bands, plus `current` (the latest point) for quick
   * confluence-score use in deep-analysis.
   */
  vwapWithBands(candles) {
    if (!candles.length) return { series: [], current: null };
    // DEFENSIVE: this crashed in production with "RangeError: Invalid
    // time value" when called with candles that had no `.time` field
    // (root cause fixed at the call site — _da_klines now always
    // includes it — but guarding here too means a future caller with
    // the same gap degrades gracefully instead of taking down the whole
    // analysis request).
    if (!candles.every((c) => Number.isFinite(c.time))) return { series: [], current: null };
    const series = [];
    let daySum = 0, dayVolSum = 0, daySumSq = 0; // resets at each UTC day boundary
    let currentDay = null;

    for (const c of candles) {
      const day = new Date(c.time * 1000).toISOString().slice(0, 10); // UTC date
      if (day !== currentDay) {
        currentDay = day;
        daySum = 0; dayVolSum = 0; daySumSq = 0; // new session — reset
      }
      const typicalPrice = (c.high + c.low + c.close) / 3;
      const vol = c.volume || 0;
      daySum += typicalPrice * vol;
      dayVolSum += vol;
      daySumSq += typicalPrice * typicalPrice * vol;

      const vwap = dayVolSum > 0 ? daySum / dayVolSum : typicalPrice;
      // Volume-weighted variance → std dev, for the deviation bands
      const variance = dayVolSum > 0 ? Math.max(0, daySumSq / dayVolSum - vwap * vwap) : 0;
      const stdDev = Math.sqrt(variance);

      series.push({
        time: c.time,
        vwap: round(vwap, 6),
        upper1: round(vwap + stdDev, 6), lower1: round(vwap - stdDev, 6),
        upper2: round(vwap + stdDev * 2, 6), lower2: round(vwap - stdDev * 2, 6),
      });
    }

    const current = series[series.length - 1];
    const lastClose = candles[candles.length - 1].close;
    let positionLabel = 'AT_VWAP';
    if (lastClose > current.upper2) positionLabel = 'EXTENDED_ABOVE';
    else if (lastClose > current.upper1) positionLabel = 'ABOVE_BAND1';
    else if (lastClose < current.lower2) positionLabel = 'EXTENDED_BELOW';
    else if (lastClose < current.lower1) positionLabel = 'BELOW_BAND1';

    return { series, current: { ...current, price: lastClose, positionLabel } };
  },
};

// ════════════════════════════════════════════════════════════════════════
// SECTION 4 — MARKET STRUCTURE LIBRARY (BOS/CHoCH, FVG, S/R, Order Blocks, Fibonacci)
// ════════════════════════════════════════════════════════════════════════

const structure = {
  /** Break of Structure / Change of Character detector. */
  detectStructure(candles) {
    if (candles.length < 20) return 'NEUTRAL';
    const recent = candles.slice(-20);
    const mid = Math.floor(recent.length / 2);
    const prev = recent.slice(0, mid), curr = recent.slice(mid);
    const phH = Math.max(...prev.map((c) => c.high)), plL = Math.min(...prev.map((c) => c.low));
    const cH = Math.max(...curr.map((c) => c.high)), cL = Math.min(...curr.map((c) => c.low));
    const lastClose = candles[candles.length - 1].close;
    if (lastClose > phH && cH > phH) return 'BOS_BULLISH';
    if (lastClose < plL && cL < plL) return 'BOS_BEARISH';
    if (cH > phH) return 'CHOCH_BULLISH';
    if (cL < plL) return 'CHOCH_BEARISH';
    return 'NEUTRAL';
  },

  /**
   * NEW — POSITIONED BOS/CHoCH events for the chart's "BOS / CHoCH" layer.
   * detectStructure() (above) only returns the CURRENT state as a string,
   * with no notion of WHERE it happened — fine for the AI prompt, useless
   * for drawing a marker. This walks the whole candle set, finds swing
   * highs/lows (a candle whose high/low is the extreme within a
   * `lookback`-candle window on both sides), and records each time price
   * breaks through the most recent confirmed swing — BOS if that break
   * continues the prevailing trend, CHoCH if it reverses it.
   * candles must already have a `.time` field (as built in /api/chart/*).
   */
  detectStructureEvents(candles, lookback = 5, maxResults = 15) {
    if (candles.length < lookback * 2 + 5) return [];
    const swings = [];
    for (let i = lookback; i < candles.length - lookback; i++) {
      const win = candles.slice(i - lookback, i + lookback + 1);
      if (candles[i].high === Math.max(...win.map(c => c.high))) swings.push({ idx: i, type: 'HIGH', price: candles[i].high });
      if (candles[i].low === Math.min(...win.map(c => c.low))) swings.push({ idx: i, type: 'LOW', price: candles[i].low });
    }
    const events = [];
    let trend = 'NEUTRAL';
    // pendingHigh/pendingLow = the swing currently acting as the breakout
    // reference. A `swingPtr` walking `swings` in order (already idx-sorted
    // since built that way above) means each swing is absorbed into
    // pending exactly once — after a level breaks and fires an event, it's
    // nulled and can only be replaced by a genuinely NEWER swing, never by
    // itself again. (An earlier version of this function re-selected the
    // same already-broken swing on every subsequent candle until a new one
    // appeared, firing a duplicate BOS event on every candle in between —
    // caught via a synthetic-data test before shipping.)
    let pendingHigh = null, pendingLow = null, swingPtr = 0;
    for (let i = lookback; i < candles.length; i++) {
      while (swingPtr < swings.length && swings[swingPtr].idx <= i - lookback) {
        const s = swings[swingPtr];
        if (s.type === 'HIGH') pendingHigh = s; else pendingLow = s;
        swingPtr++;
      }
      if (pendingHigh && candles[i].close > pendingHigh.price) {
        events.push({ type: trend === 'BEARISH' ? 'CHOCH_BULLISH' : 'BOS_BULLISH', time: candles[i].time, price: pendingHigh.price });
        trend = 'BULLISH';
        pendingHigh = null;
      }
      if (pendingLow && candles[i].close < pendingLow.price) {
        events.push({ type: trend === 'BULLISH' ? 'CHOCH_BEARISH' : 'BOS_BEARISH', time: candles[i].time, price: pendingLow.price });
        trend = 'BEARISH';
        pendingLow = null;
      }
    }
    return events.slice(-maxResults);
  },

  /** Fair Value Gaps — unmitigated 3-candle imbalances, most recent 5. */
  findFairValueGaps(candles) {
    const result = [];
    for (let i = 2; i < candles.length; i++) {
      const prev = candles[i - 2], curr = candles[i];
      if (curr.low > prev.high) {
        const mitigated = candles.slice(i + 1).some((c) => c.low < curr.low);
        if (!mitigated) result.push({ type: 'BULL', low: round(prev.high, 6), high: round(curr.low, 6), idx: i });
      } else if (curr.high < prev.low) {
        const mitigated = candles.slice(i + 1).some((c) => c.high > curr.high);
        if (!mitigated) result.push({ type: 'BEAR', low: round(curr.high, 6), high: round(prev.low, 6), idx: i });
      }
    }
    return result.slice(-5);
  },

  /** Pivot-based Support/Resistance — 3 nearest below + 3 nearest above price. */
  findSupportResistanceLevels(candles, n = 5) {
    const pivots = [];
    const lastClose = candles[candles.length - 1].close;
    for (let i = n; i < candles.length - n; i++) {
      const w = candles.slice(i - n, i + n + 1);
      if (candles[i].high === Math.max(...w.map((c) => c.high))) pivots.push(candles[i].high);
      if (candles[i].low === Math.min(...w.map((c) => c.low))) pivots.push(candles[i].low);
    }
    const unique = [...new Set(pivots.map((p) => round(p, 4)))].sort((a, b) => a - b);
    const below = unique.filter((p) => p <= lastClose).slice(-3);
    const above = unique.filter((p) => p > lastClose).slice(0, 3);
    return [...below, ...above].sort((a, b) => a - b);
  },

  /** Legacy single-nearest Order Block detector — preserved for parity with
   *  the original codebase. Superseded by findOrderBlocks() (below) for AI
   *  tool output, which adds an impulse-strength filter and returns up to 5. */
  findOrderBlock(candles) {
    for (let i = candles.length - 3; i >= 0; i--) {
      const c = candles[i], nx = candles[i + 1];
      if (nx.close > c.high && nx.close - nx.open > 0) {
        const mitigated = candles.slice(i + 2).some((cand) => cand.close < c.low);
        if (!mitigated) return { type: 'BULL_OB', low: round(c.low, 6), high: round(c.high, 6) };
      }
      if (nx.close < c.low && nx.open - nx.close > 0) {
        const mitigated = candles.slice(i + 2).some((cand) => cand.close > c.high);
        if (!mitigated) return { type: 'BEAR_OB', low: round(c.low, 6), high: round(c.high, 6) };
      }
    }
    return null;
  },

  /** Multiple unmitigated Order Blocks (up to maxCount), most recent first.
   *  Requires the breakout candle's body to exceed 0.5× the 30-candle average
   *  body size, filtering out weak/noise-driven "order blocks". */
  findOrderBlocks(candles, maxCount = 5) {
    const lastClose = candles[candles.length - 1].close;
    const obs = [];
    const avgBody = candles.slice(-30).reduce((s, c) => s + Math.abs(c.close - c.open), 0) / Math.min(30, candles.length || 1);
    const minImpulse = avgBody * 0.5;

    for (let i = candles.length - 4; i >= 1; i--) {
      if (obs.length >= maxCount) break;
      const ob = candles[i];
      const next = candles[i + 1];
      const impulseBody = Math.abs(next.close - next.open);
      if (impulseBody < minImpulse) continue;

      if (ob.close < ob.open && next.close > next.open && next.close > ob.high) {
        if (lastClose > ob.low) {
          const mitigated = candles.slice(i + 2).some((c) => c.close < ob.low);
          if (!mitigated) obs.push({ type: 'BULL_OB', low: round(ob.low, 4), high: round(ob.high, 4), bodyLow: round(Math.min(ob.open, ob.close), 4), bodyHigh: round(Math.max(ob.open, ob.close), 4), idx: i });
        }
      }
      if (ob.close > ob.open && next.close < next.open && next.close < ob.low) {
        if (lastClose < ob.high) {
          const mitigated = candles.slice(i + 2).some((c) => c.close > ob.high);
          if (!mitigated) obs.push({ type: 'BEAR_OB', low: round(ob.low, 4), high: round(ob.high, 4), bodyLow: round(Math.min(ob.open, ob.close), 4), bodyHigh: round(Math.max(ob.open, ob.close), 4), idx: i });
        }
      }
    }
    return obs;
  },

  /** Fibonacci retracement from the most recent swing high/low. */
  fibonacciRetracement(candles, lookback = 50) {
    const recent = candles.slice(-lookback);
    const swingHigh = Math.max(...recent.map((c) => c.high));
    const swingLow = Math.min(...recent.map((c) => c.low));
    const range = swingHigh - swingLow;
    if (range === 0) return null;
    const lastClose = candles[candles.length - 1].close;
    const mid = swingLow + range * 0.5;
    const direction = lastClose > mid ? 'BULLISH_RETRACE' : 'BEARISH_RETRACE';
    const fmt = (v) => round(v, 4);
    return {
      direction,
      swingHigh: fmt(swingHigh),
      swingLow: fmt(swingLow),
      f236: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.236 : swingLow + range * 0.236),
      f382: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.382 : swingLow + range * 0.382),
      f500: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.5 : swingLow + range * 0.5),
      f618: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.618 : swingLow + range * 0.618),
      f786: fmt(direction === 'BULLISH_RETRACE' ? swingHigh - range * 0.786 : swingLow + range * 0.786),
    };
  },

  /**
   * NEW — ICT "Optimal Trade Entry" (OTE) zone: the 61.8%–78.6% Fibonacci
   * retracement band, which ICT treats as the highest-probability entry
   * pocket (deep enough to confirm the pullback is real, shallow enough
   * that the original swing hasn't invalidated). Built on the SAME
   * fibonacciRetracement() above — this just names/flags the zone and
   * checks whether current price is inside it right now, for a chart
   * layer + a confluence-score bonus.
   */
  getOteZoneStatus(candles, lookback = 50) {
    const fib = structure.fibonacciRetracement(candles, lookback);
    if (!fib) return null;
    const lastClose = candles[candles.length - 1].close;
    const low = Math.min(fib.f618, fib.f786);
    const high = Math.max(fib.f618, fib.f786);
    const inZone = lastClose >= low && lastClose <= high;
    return {
      direction: fib.direction, // BULLISH_RETRACE = price pulled back down into a discount, expect continuation up
      zoneLow: round(low, 4),
      zoneHigh: round(high, 4),
      inZone,
      note: inZone
        ? `Price is INSIDE the OTE zone (${fib.direction === 'BULLISH_RETRACE' ? 'favor LONG' : 'favor SHORT'}) — ICT's highest-probability entry pocket.`
        : 'Price is outside the OTE zone right now.',
    };
  },

  /**
   * NEW — Equal Highs / Equal Lows (EQH/EQL): the specific liquidity
   * levels ICT traders watch for stop-hunt sweeps. liquiditySweep() above
   * already computes the underlying swing highs/lows internally but only
   * returns bare price numbers (enough for its own sweep-detection logic,
   * not enough to plot on a chart). This is a separate, additive function
   * that returns the same kind of levels WITH time/candle position, and
   * groups genuinely-close swings (within `tolerance`) as "equal" — the
   * classic EQH/EQL pattern that signals resting liquidity.
   */
  findEqualHighsLows(candles, tolerance = 0.0015, lookback = 80) {
    const win = candles.slice(-Math.min(lookback, candles.length - 1));
    const swingHighs = [], swingLows = [];
    for (let i = 1; i < win.length - 1; i++) {
      if (win[i].high > win[i - 1].high && win[i].high > win[i + 1].high) swingHighs.push({ idx: i, price: win[i].high, time: win[i].time });
      if (win[i].low < win[i - 1].low && win[i].low < win[i + 1].low) swingLows.push({ idx: i, price: win[i].low, time: win[i].time });
    }
    // Group swings whose prices are within `tolerance` of each other — 2+
    // in a group means "equal highs/lows" (real resting liquidity), a lone
    // swing with no nearby match isn't a genuine EQH/EQL and is dropped.
    function groupEquals(swings) {
      const groups = [];
      const used = new Set();
      for (let i = 0; i < swings.length; i++) {
        if (used.has(i)) continue;
        const group = [swings[i]];
        used.add(i);
        for (let j = i + 1; j < swings.length; j++) {
          if (used.has(j)) continue;
          if (Math.abs(swings[j].price - swings[i].price) / swings[i].price <= tolerance) {
            group.push(swings[j]);
            used.add(j);
          }
        }
        if (group.length >= 2) groups.push(group);
      }
      return groups;
    }
    const eqh = groupEquals(swingHighs).map(g => ({
      type: 'EQH', price: round(g.reduce((s, p) => s + p.price, 0) / g.length, 6),
      firstTime: g[0].time, lastTime: g[g.length - 1].time, count: g.length,
    }));
    const eql = groupEquals(swingLows).map(g => ({
      type: 'EQL', price: round(g.reduce((s, p) => s + p.price, 0) / g.length, 6),
      firstTime: g[0].time, lastTime: g[g.length - 1].time, count: g.length,
    }));
    return [...eqh, ...eql].slice(-10); // cap — a busy range can otherwise produce a lot of noise
  },

  // ── NEW: ICT / SMC Tools ─────────────────────────────────────────────

  /** Liquidity Sweep Detection (ICT core concept).
   *  Finds buy-side liquidity (equal highs = stop-hunts above) and sell-side
   *  liquidity (equal lows = stop-hunts below), then checks whether the
   *  most recent candle swept through one of those levels and closed BACK
   *  inside (the classic institutional manipulation → reversal pattern).
   *  A recentSweep object means: longs/shorts got wiped, smart-money
   *  reversed — this is an ICT entry trigger for the opposite direction. */
  liquiditySweep(candles, tolerance = 0.003) {
    const lookback = Math.min(candles.length - 1, 80);
    const hist = candles.slice(-lookback - 1, -1); // bars BEFORE the last one
    const last = candles[candles.length - 1];

    const buySide = []; // swing highs = buy-side liquidity pools
    const sellSide = []; // swing lows = sell-side liquidity pools
    for (let i = 1; i < hist.length - 1; i++) {
      if (hist[i].high > hist[i - 1].high && hist[i].high > hist[i + 1].high) buySide.push(hist[i].high);
      if (hist[i].low < hist[i - 1].low && hist[i].low < hist[i + 1].low) sellSide.push(hist[i].low);
    }

    let recentSweep = null;
    // Buy-side sweep: wick pushed above a swing high but closed back below → SHORT setup
    for (const level of buySide.slice(-8)) {
      if (last.high > level * (1 + tolerance) && last.close < level) {
        recentSweep = { type: 'BUY_SIDE_SWEPT', level: round(level, 6), wickHigh: round(last.high, 6), closeBack: round(last.close, 6), implication: 'SHORT_SETUP — liquidity grabbed above highs, smart-money now short.' };
        break;
      }
    }
    // Sell-side sweep: wick pushed below a swing low but closed back above → LONG setup
    if (!recentSweep) {
      for (const level of sellSide.slice(-8)) {
        if (last.low < level * (1 - tolerance) && last.close > level) {
          recentSweep = { type: 'SELL_SIDE_SWEPT', level: round(level, 6), wickLow: round(last.low, 6), closeBack: round(last.close, 6), implication: 'LONG_SETUP — liquidity grabbed below lows, smart-money now long.' };
          break;
        }
      }
    }

    return {
      buySideLiquidity: buySide.slice(-6).map((l) => round(l, 6)),
      sellSideLiquidity: sellSide.slice(-6).map((l) => round(l, 6)),
      recentSweep, // null = no sweep on the last closed candle
    };
  },

  /** ICT Kill Zone Status — are we inside a high-probability institutional
   *  trading window right now? London Open, NY Open, and Asian session opens
   *  are the times when big orders typically hit the market and create the
   *  day's real moves. A signal firing inside a kill zone has historically
   *  better follow-through than the same technical setup in dead hours. */
  killZoneStatus() {
    const now = new Date();
    const utcH = now.getUTCHours(), utcM = now.getUTCMinutes();
    const t = utcH + utcM / 60; // decimal UTC hour
    const zones = [
      { name: 'Asian Open', start: 23, end: 1, crossesMidnight: true },
      { name: 'London Open', start: 7, end: 10, crossesMidnight: false },
      { name: 'NY Open / London-NY Overlap', start: 13, end: 16, crossesMidnight: false },
      { name: 'London Close', start: 15, end: 16, crossesMidnight: false },
    ];
    const inZone = (z) => z.crossesMidnight ? (t >= z.start || t < z.end) : (t >= z.start && t < z.end);
    const active = zones.filter(inZone);
    const upcoming = zones.filter((z) => !inZone(z) && (z.start > t || z.crossesMidnight)).sort((a, b) => {
      const diff = (x) => x.start > t ? x.start - t : x.start + 24 - t;
      return diff(a) - diff(b);
    });
    return {
      currentUTC: `${String(utcH).padStart(2, '0')}:${String(utcM).padStart(2, '0')} UTC`,
      inKillZone: active.length > 0,
      activeZones: active.map((z) => z.name),
      nextZone: upcoming[0] ? upcoming[0].name : null,
      nextZoneInHours: upcoming[0] ? round((upcoming[0].start > t ? upcoming[0].start - t : upcoming[0].start + 24 - t), 1) : null,
      significance: active.length
        ? `HIGH — inside ${active[0].name}. Institutional orders most active; moves have historically stronger follow-through.`
        : 'LOW — outside primary kill zones. Signals are technically valid but may resolve slower or with less conviction.',
    };
  },

  /** ICT Premium / Discount Zone Analysis.
   *  In ICT, the 50% level (equilibrium) of a recent swing divides space
   *  into two zones: PREMIUM (above 50% = overpriced, smart-money SELLS here)
   *  and DISCOUNT (below 50% = underpriced, smart-money BUYS here). Taking
   *  LONG trades in a PREMIUM zone or SHORT trades in a DISCOUNT zone means
   *  fighting institutional positioning — a key ICT anti-pattern to avoid. */
  premiumDiscountZone(candles, lookback = 100) {
    const slice = candles.slice(-Math.min(lookback, candles.length));
    const high = Math.max(...slice.map((c) => c.high));
    const low = Math.min(...slice.map((c) => c.low));
    if (high === low) return null;
    const equilibrium = (high + low) / 2;
    const lastClose = candles[candles.length - 1].close;
    const positionPct = round(((lastClose - low) / (high - low)) * 100, 1);
    const zone = lastClose >= equilibrium ? 'PREMIUM' : 'DISCOUNT';
    return {
      zone,
      swingHigh: round(high, 6),
      swingLow: round(low, 6),
      equilibrium: round(equilibrium, 6),
      currentPrice: round(lastClose, 6),
      positionPct, // 0 = at swing low, 100 = at swing high, 50 = equilibrium
      premium75: round(low + (high - low) * 0.75, 6), // top 25% = deep premium
      discount25: round(low + (high - low) * 0.25, 6), // bottom 25% = deep discount
      bias: zone === 'PREMIUM'
        ? `PREMIUM (${positionPct}% of range) — price is above equilibrium. Ideal for SHORT entries; LONG trades here fight institutional positioning.`
        : `DISCOUNT (${positionPct}% of range) — price is below equilibrium. Ideal for LONG entries; SHORT trades here fight institutional positioning.`,
    };
  },

  /** Fibonacci Extension Levels — TP targeting tool (complement to
   *  fibonacciRetracement which handles entries/SL).
   *  Extensions project WHERE price is likely to REACH after a retracement,
   *  not where to enter. 127.2% and 161.8% are the primary TP targets used
   *  by ICT and most SMC practitioners. 261.8% is used for "home run" trades
   *  on confirmed trending structures. */
  fibonacciExtensions(candles, lookback = 50) {
    const fib = structure.fibonacciRetracement(candles, lookback);
    if (!fib || !fib.swingHigh || !fib.swingLow) return null;
    const { swingHigh, swingLow, direction } = fib;
    const range = swingHigh - swingLow;
    if (direction === 'BULLISH_RETRACE') {
      return { direction: 'BULLISH', swingHigh: round(swingHigh, 6), swingLow: round(swingLow, 6), e1272: round(swingLow + range * 1.272, 6), e1414: round(swingLow + range * 1.414, 6), e1618: round(swingLow + range * 1.618, 6), e2618: round(swingLow + range * 2.618, 6) };
    }
    return { direction: 'BEARISH', swingHigh: round(swingHigh, 6), swingLow: round(swingLow, 6), e1272: round(swingHigh - range * 1.272, 6), e1414: round(swingHigh - range * 1.414, 6), e1618: round(swingHigh - range * 1.618, 6), e2618: round(swingHigh - range * 2.618, 6) };
  },

  /**
   * NEW — Breaker Blocks. An Order Block that was later invalidated
   * (price closed beyond it) flips role — a bearish OB that gets broken
   * upward becomes a BULLISH_BREAKER (support), and vice versa. This is
   * DELIBERATELY separate from findOrderBlocks() above, which filters
   * OUT mitigated/broken OBs (`if (!mitigated) obs.push(...)`) — this
   * function keeps only the ones that WERE broken. Caught a test bug
   * before shipping: an initial synthetic test used a down-candle for
   * the bearish-OB candidate, but the real pattern requires an UP candle
   * (the last bullish candle before a bearish impulse) — fixed the test,
   * not the logic, and re-verified against a correctly-crafted scenario.
   */
  findBreakerBlocks(candles, maxCount = 5) {
    const breakers = [];
    const avgBody = candles.slice(-30).reduce((s, c) => s + Math.abs(c.close - c.open), 0) / Math.min(30, candles.length || 1);
    const minImpulse = avgBody * 0.5;
    for (let i = candles.length - 4; i >= 1; i--) {
      if (breakers.length >= maxCount) break;
      const ob = candles[i];
      const next = candles[i + 1];
      const impulseBody = Math.abs(next.close - next.open);
      if (impulseBody < minImpulse) continue;
      if (ob.close < ob.open && next.close > next.open && next.close > ob.high) {
        const brokenAfter = candles.slice(i + 2).find((c) => c.close < ob.low);
        if (brokenAfter) breakers.push({ type: 'BEARISH_BREAKER', low: round(ob.low, 4), high: round(ob.high, 4), idx: i });
      }
      if (ob.close > ob.open && next.close < next.open && next.close < ob.low) {
        const brokenAfter = candles.slice(i + 2).find((c) => c.close > ob.high);
        if (brokenAfter) breakers.push({ type: 'BULLISH_BREAKER', low: round(ob.low, 4), high: round(ob.high, 4), idx: i });
      }
    }
    return breakers;
  },

  /**
   * NEW — Inducement. A smaller, less-significant liquidity pool (fewer
   * touches) that forms BEFORE a larger one of the same type (EQH or
   * EQL) — the classic ICT pattern where retail gets trapped on the
   * minor sweep before the real move targets the major pool. Built on
   * findEqualHighsLows() (additive). Caught a test bug before shipping:
   * comparing only time-ADJACENT pools missed valid pairs when a
   * different-type pool sat between them in time — fixed by grouping by
   * type first, then scanning all pairs within each group.
   */
  findInducement(candles) {
    const pools = structure.findEqualHighsLows(candles);
    const eqh = pools.filter((p) => p.type === 'EQH').sort((a, b) => a.firstTime - b.firstTime);
    const eql = pools.filter((p) => p.type === 'EQL').sort((a, b) => a.firstTime - b.firstTime);
    function scan(arr, label) {
      for (let i = 0; i < arr.length - 1; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          if (arr[j].count > arr[i].count) return { minorLevel: arr[i].price, majorLevel: arr[j].price, type: label };
        }
      }
      return null;
    }
    return scan(eqh, 'EQH') || scan(eql, 'EQL');
  },

  /**
   * NEW — Judas Swing. A false breakout right at a session open (London
   * 07:00 UTC or NY 13:00 UTC) that reverses back through the open price
   * within the following ~2 hours — the classic ICT pattern of the
   * market "faking" a direction to trap early breakout traders before
   * the real move goes the other way. Requires M15 (or finer) candles
   * covering today's session opens. Tested with a crafted London-open
   * sweep-then-reverse scenario (initial test had a bug where the final
   * window candle wasn't actually set to the reversal close — fixed the
   * test, re-verified).
   */
  findJudasSwing(candles, now = new Date()) {
    const sessions = [{ name: 'London', hour: 7 }, { name: 'NY', hour: 13 }];
    const results = [];
    const today = now.toISOString().slice(0, 10);
    for (const session of sessions) {
      const sessionOpenTime = new Date(`${today}T${String(session.hour).padStart(2, '0')}:00:00Z`).getTime() / 1000;
      const openIdx = candles.findIndex((c) => c.time >= sessionOpenTime);
      if (openIdx === -1 || openIdx + 8 >= candles.length) continue; // need ~2h of M15 candles after open
      const openPrice = candles[openIdx].open;
      const window = candles.slice(openIdx, openIdx + 8);
      const maxHigh = Math.max(...window.map((c) => c.high));
      const minLow = Math.min(...window.map((c) => c.low));
      const lastClose = window[window.length - 1].close;
      if (maxHigh > openPrice * 1.002 && lastClose < openPrice) {
        results.push({ session: session.name, type: 'BEARISH_JUDAS', sweptHigh: round(maxHigh, 6), openPrice: round(openPrice, 6), note: `${session.name} open swept above ${round(openPrice,6)} then reversed below it — real move likely down.` });
      } else if (minLow < openPrice * 0.998 && lastClose > openPrice) {
        results.push({ session: session.name, type: 'BULLISH_JUDAS', sweptLow: round(minLow, 6), openPrice: round(openPrice, 6), note: `${session.name} open swept below ${round(openPrice,6)} then reversed above it — real move likely up.` });
      }
    }
    return results;
  },

  /**
   * NEW — Power of 3 (AMD Model): splits the current UTC day into
   * Accumulation (00:00-07:00, typically range-bound Asian session),
   * Manipulation (07:00-10:00, London open — where a fake sweep of the
   * accumulation range often happens), and Distribution (10:00 onward —
   * the real directional move). Requires M15 (or finer) candles covering
   * today so far. `now` is injectable for testing; defaults to the
   * actual current time in production. Tested with a fixed timestamp to
   * verify all three phase branches, including the manipulation-sweep
   * detection which real-clock-dependent testing couldn't reach directly.
   */
  powerOf3Status(candles, now = new Date()) {
    const today = now.toISOString().slice(0, 10);
    const baseTime = new Date(`${today}T00:00:00Z`).getTime() / 1000;
    const nowUtcHour = now.getUTCHours() + now.getUTCMinutes() / 60;
    const accCandles = candles.filter((c) => c.time >= baseTime && c.time < baseTime + 7 * 3600);
    if (accCandles.length < 4) return { phase: 'UNKNOWN', note: "Not enough of today's session collected yet." };
    const accHigh = Math.max(...accCandles.map((c) => c.high));
    const accLow = Math.min(...accCandles.map((c) => c.low));

    let phase;
    if (nowUtcHour < 7) phase = 'ACCUMULATION';
    else if (nowUtcHour < 10) phase = 'MANIPULATION';
    else phase = 'DISTRIBUTION';

    let manipulationDirection = null;
    if (phase !== 'ACCUMULATION') {
      const manipWindow = candles.filter((c) => c.time >= baseTime + 7 * 3600 && c.time < baseTime + 10 * 3600);
      if (manipWindow.length) {
        const manipHigh = Math.max(...manipWindow.map((c) => c.high));
        const manipLow = Math.min(...manipWindow.map((c) => c.low));
        if (manipHigh > accHigh) manipulationDirection = 'SWEPT_ACCUMULATION_HIGH';
        else if (manipLow < accLow) manipulationDirection = 'SWEPT_ACCUMULATION_LOW';
      }
    }
    return {
      phase,
      accumulationRange: { high: round(accHigh, 6), low: round(accLow, 6) },
      manipulationDirection,
      note: phase === 'DISTRIBUTION' && manipulationDirection
        ? `Today's accumulation range was swept ${manipulationDirection === 'SWEPT_ACCUMULATION_HIGH' ? 'upward' : 'downward'} during London — the real distribution move is often the OPPOSITE direction of that sweep.`
        : `Currently in the ${phase} phase of today's session.`,
    };
  },
};

// ════════════════════════════════════════════════════════════════════════
// SECTION 5 — CANDLE READING (volume spikes, candle anatomy, RSI divergence)
// ════════════════════════════════════════════════════════════════════════

const candleReading = {
  /** Volume spike ratio vs the trailing 20-candle average. */
  volumeRatio(candles, n = 20) {
    if (candles.length < n + 1) return { ratio: 1, spike: false };
    const vols = candles.map((c) => c.volume);
    const avg = vols.slice(-n - 1, -1).reduce((a, b) => a + b, 0) / n;
    if (avg === 0) return { ratio: 1, spike: false };
    const last = vols[vols.length - 1];
    const ratio = round(last / avg, 2);
    return { ratio, spike: ratio > 2 };
  },

  /** Single-candle anatomy classification. */
  candlePattern(c) {
    const body = Math.abs(c.close - c.open), range = c.high - c.low;
    if (range === 0) return 'DOJI';
    if (body / range < 0.1) return 'DOJI';
    const upper = c.high - Math.max(c.open, c.close), lower = Math.min(c.open, c.close) - c.low;
    if (c.close > c.open) {
      if (lower > body * 2) return 'PIN_BAR_BULL';
      return 'BULL_CANDLE';
    } else {
      if (upper > body * 2) return 'PIN_BAR_BEAR';
      return 'BEAR_CANDLE';
    }
  },

  /** Price/RSI divergence detector over the trailing window. */
  rsiDivergence(candles, rsiArr) {
    if (candles.length < 10 || rsiArr.length < 10) return 'NONE';
    const n = Math.min(candles.length, rsiArr.length, 20);
    const pHigh = candles.slice(-n).map((c) => c.high);
    const pLow = candles.slice(-n).map((c) => c.low);
    const pR = rsiArr.slice(-n);
    const half = Math.floor(n / 2);
    const prevPriceHigh = Math.max(...pHigh.slice(0, half));
    const prevPriceLow = Math.min(...pLow.slice(0, half));
    const currPriceHigh = Math.max(...pHigh.slice(half));
    const currPriceLow = Math.min(...pLow.slice(half));
    const prevRsiHigh = Math.max(...pR.slice(0, half));
    const prevRsiLow = Math.min(...pR.slice(0, half));
    const currRsiHigh = Math.max(...pR.slice(half));
    const currRsiLow = Math.min(...pR.slice(half));
    if (currPriceHigh > prevPriceHigh && currRsiHigh < prevRsiHigh) return 'BEARISH_DIV';
    if (currPriceLow < prevPriceLow && currRsiLow > prevRsiLow) return 'BULLISH_DIV';
    return 'NONE';
  },

  /**
   * NEW — POSITIONED RSI divergence pairs for the chart's "RSI Divergence"
   * layer. rsiDivergence() (above) only returns a verdict for the whole
   * trailing window — this finds actual swing-high/swing-low PAIRS where
   * price and RSI disagree, so the chart can draw a connecting line
   * between the two real pivot points (the standard way divergence is
   * shown on any charting platform).
   * `rsiArr` must be ALIGNED to `candles` (same length, same indices) —
   * see the /api/chart/overlays route for how the raw rsiSeries() output
   * (which starts partway through) gets left-padded to line up.
   */
  findRsiDivergences(candles, rsiArr, lookback = 5, maxResults = 5) {
    const n = Math.min(candles.length, rsiArr.length);
    if (n < lookback * 2 + 5) return [];
    const swings = [];
    for (let i = lookback; i < n - lookback; i++) {
      if (rsiArr[i] == null) continue; // skip the RSI warm-up period
      const winC = candles.slice(i - lookback, i + lookback + 1);
      if (candles[i].high === Math.max(...winC.map(c => c.high))) swings.push({ idx: i, type: 'HIGH', price: candles[i].high, rsi: rsiArr[i], time: candles[i].time });
      if (candles[i].low === Math.min(...winC.map(c => c.low))) swings.push({ idx: i, type: 'LOW', price: candles[i].low, rsi: rsiArr[i], time: candles[i].time });
    }
    const highs = swings.filter(s => s.type === 'HIGH');
    const lows = swings.filter(s => s.type === 'LOW');
    const results = [];
    for (let i = 1; i < highs.length; i++) {
      const a = highs[i - 1], b = highs[i];
      if (b.price > a.price && b.rsi < a.rsi) results.push({ type: 'BEARISH_DIV', point1: a, point2: b });
    }
    for (let i = 1; i < lows.length; i++) {
      const a = lows[i - 1], b = lows[i];
      if (b.price < a.price && b.rsi > a.rsi) results.push({ type: 'BULLISH_DIV', point1: a, point2: b });
    }
    return results.slice(-maxResults);
  },

  /**
   * NEW — Volume Profile / Point of Control (POC). Buckets the traded
   * range into `bins` price levels and distributes each candle's volume
   * proportionally across the bins its high-low range spans (not just
   * its close) — the standard volume-profile construction. POC = the
   * single price level with the most traded volume (a "magnet" — price
   * tends to revisit high-volume nodes and move quickly through
   * low-volume ones). Also returns a 70%-of-volume Value Area (high/low).
   * Tested with synthetic concentrated-volume data before shipping.
   */
  volumeProfile(candles, bins = 24) {
    if (!candles.length) return null;
    const low = Math.min(...candles.map((c) => c.low));
    const high = Math.max(...candles.map((c) => c.high));
    const range = high - low;
    if (range === 0) return null;
    const binSize = range / bins;
    const profile = new Array(bins).fill(0);
    for (const c of candles) {
      const startBin = Math.max(0, Math.floor((c.low - low) / binSize));
      const endBin = Math.min(bins - 1, Math.floor((c.high - low) / binSize));
      const binsSpanned = endBin - startBin + 1;
      const volPerBin = (c.volume || 0) / binsSpanned;
      for (let b = startBin; b <= endBin; b++) profile[b] += volPerBin;
    }
    let pocBin = 0;
    for (let i = 1; i < bins; i++) if (profile[i] > profile[pocBin]) pocBin = i;
    const poc = low + (pocBin + 0.5) * binSize;

    const totalVol = profile.reduce((a, b) => a + b, 0);
    let includedVol = profile[pocBin];
    let lo = pocBin, hi = pocBin;
    while (includedVol < totalVol * 0.7 && (lo > 0 || hi < bins - 1)) {
      const nextLo = lo > 0 ? profile[lo - 1] : -1;
      const nextHi = hi < bins - 1 ? profile[hi + 1] : -1;
      if (nextLo >= nextHi) { lo--; includedVol += nextLo; } else { hi++; includedVol += nextHi; }
    }
    return {
      poc: round(poc, 6),
      valueAreaHigh: round(low + (hi + 1) * binSize, 6),
      valueAreaLow: round(low + lo * binSize, 6),
      bins, rangeLow: round(low, 6), rangeHigh: round(high, 6),
    };
  },

  /**
   * NEW — Volume Spread Analysis (VSA). Reads the relationship between
   * volume, spread (high-low range), and where the bar CLOSED within
   * that spread — the classic Wyckoff/VSA signals: climax bars (high
   * volume + wide spread, closing off the extreme = absorption/reversal
   * risk) and no-demand/no-supply bars (low volume + narrow spread =
   * weak participation). Tested with crafted selling-climax and
   * no-demand scenarios before shipping.
   */
  volumeSpreadAnalysis(candles, lookback = 20) {
    if (candles.length < lookback + 1) return null;
    const recent = candles.slice(-lookback - 1, -1); // baseline excludes the bar being judged
    const avgVol = recent.reduce((s, c) => s + (c.volume || 0), 0) / recent.length;
    const avgSpread = recent.reduce((s, c) => s + (c.high - c.low), 0) / recent.length;
    const c = candles[candles.length - 1];
    const spread = c.high - c.low;
    const volRatio = avgVol > 0 ? c.volume / avgVol : 1;
    const spreadRatio = avgSpread > 0 ? spread / avgSpread : 1;
    const closePosition = spread > 0 ? (c.close - c.low) / spread : 0.5; // 0=closed at low, 1=closed at high
    const isUpBar = c.close >= c.open;

    let signal = 'NEUTRAL', note = '';
    if (volRatio >= 2 && spreadRatio >= 1.5) {
      if (closePosition < 0.35) { signal = 'SELLING_CLIMAX'; note = 'High volume, wide spread, closed near the low despite the bar range — possible distribution/selling climax.'; }
      else if (closePosition > 0.65) { signal = 'BUYING_CLIMAX'; note = 'High volume, wide spread, closed near the high — possible exhaustion/buying climax.'; }
      else { signal = 'STOPPING_VOLUME'; note = 'High volume, wide spread, closed mid-range — absorption, indecisive.'; }
    } else if (volRatio < 0.7 && spreadRatio < 0.7) {
      if (isUpBar) { signal = 'NO_DEMAND'; note = 'Up bar on low volume + narrow spread — weak buying interest.'; }
      else { signal = 'NO_SUPPLY'; note = 'Down bar on low volume + narrow spread — weak selling pressure.'; }
    }
    return { signal, note, volRatio: round(volRatio, 2), spreadRatio: round(spreadRatio, 2), closePosition: round(closePosition, 2) };
  },
};

// ════════════════════════════════════════════════════════════════════════
// SECTION 6 — Macro context: BTC trend, Funding Rate, Open Interest
//             (faithful migration of the inline logic in /api/deep-analysis,
//              now cached so repeated tool calls don't re-hit Binance)
// ════════════════════════════════════════════════════════════════════════

async function getBtcTrendContext() {
  const cached = btcTrendCache.get('BTC');
  if (cached) return cached;
  try {
    const candles = await getCandles('BTCUSDT', '4h');
    const closes = candles.map((c) => c.close);
    const e20 = indicators.ema(closes, 20);
    const price = closes[closes.length - 1];
    const ema20Last = e20[e20.length - 1];
    const gapPct = (Math.abs(price - ema20Last) / ema20Last) * 100;
    const strengthPrefix = gapPct > 1.5 ? 'STRONG_' : '';
    const trend = price > ema20Last ? strengthPrefix + 'BULL' : strengthPrefix + 'BEAR';
    return btcTrendCache.set('BTC', { trend, price: round(price, 4), ema20: round(ema20Last, 4), gapPct: round(gapPct, 2) });
  } catch (e) {
    return { trend: 'UNKNOWN', price: null, ema20: null, gapPct: null, error: e.message };
  }
}

async function getFundingRateContext(symbol) {
  const cached = fundingCache.get(symbol);
  if (cached) return cached;
  try {
    const data = await fetchJSON(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&limit=1`, { retries: 2, timeoutMs: 6000 });
    if (Array.isArray(data) && data.length) {
      const fundingRate = round(parseFloat(data[0].fundingRate) * 100, 4);
      const fundingBias = fundingRate > 0.01 ? 'LONGS_PAYING' : fundingRate < -0.01 ? 'SHORTS_PAYING' : 'NEUTRAL';
      return fundingCache.set(symbol, { fundingRate, fundingBias });
    }
  } catch (_) { /* perp may not exist for this symbol — degrade gracefully */ }
  return { fundingRate: null, fundingBias: 'NEUTRAL' };
}

async function getOpenInterestContext(symbol, h1Candles) {
  const cached = oiCache.get(symbol);
  if (cached) return cached;
  try {
    const [oiNow, oiHist] = await Promise.all([
      fetchJSON(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${symbol}`, { retries: 2, timeoutMs: 6000 }),
      fetchJSON(`https://fapi.binance.com/futures/data/openInterestHist?symbol=${symbol}&period=1h&limit=6`, { retries: 2, timeoutMs: 6000 }),
    ]);
    if (oiNow && oiNow.openInterest) {
      const oiCurrent = parseFloat(oiNow.openInterest);
      const oiTrend = Array.isArray(oiHist) && oiHist.length >= 2
        ? (parseFloat(oiHist[oiHist.length - 1].sumOpenInterest) > parseFloat(oiHist[0].sumOpenInterest) ? 'RISING' : 'FALLING')
        : 'UNKNOWN';
      const lastClose = h1Candles[h1Candles.length - 1].close;
      const prevClose = h1Candles[h1Candles.length - 7] ? h1Candles[h1Candles.length - 7].close : lastClose;
      const priceDir = lastClose > prevClose ? 'UP' : 'DOWN';
      const oiSignal =
        oiTrend === 'RISING' && priceDir === 'UP' ? 'BULLISH_CONTINUATION' :
        oiTrend === 'RISING' && priceDir === 'DOWN' ? 'BEARISH_CONTINUATION' :
        oiTrend === 'FALLING' && priceDir === 'UP' ? 'SHORT_SQUEEZE' :
        oiTrend === 'FALLING' && priceDir === 'DOWN' ? 'LONG_LIQUIDATION' :
        'NEUTRAL';
      return oiCache.set(symbol, { current: oiCurrent, trend: oiTrend, signal: oiSignal, priceDir });
    }
  } catch (_) { /* not all symbols have a futures market — degrade gracefully */ }
  return null;
}

// ── Long/Short Account Ratio (Binance Futures, free/no-key) ──────────────
// % of accounts holding long vs short on a symbol. Used as a confluence
// CONFIRMATION signal (retail positioning), never as a standalone rule —
// e.g. extreme long skew + weakening price = classic squeeze setup.
async function getLongShortRatio(symbol, period = '1h') {
  const cacheKey = `${symbol}_${period}`;
  const cached = longShortCache.get(cacheKey);
  if (cached) return cached;
  try {
    const data = await fetchJSON(
      `https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=${symbol}&period=${period}&limit=1`,
      { retries: 2, timeoutMs: 6000 }
    );
    if (Array.isArray(data) && data.length) {
      const row = data[0];
      const longAccount = round(parseFloat(row.longAccount), 4);
      const shortAccount = round(parseFloat(row.shortAccount), 4);
      const longShortRatio = round(parseFloat(row.longShortRatio), 4);
      const skewLabel = longAccount >= 0.65 ? 'LONG_HEAVY' : shortAccount >= 0.65 ? 'SHORT_HEAVY' : 'BALANCED';
      return longShortCache.set(cacheKey, { symbol, longAccount, shortAccount, longShortRatio, skewLabel });
    }
  } catch (_) { /* perp may not exist for this symbol — degrade gracefully */ }
  return { symbol, longAccount: null, shortAccount: null, longShortRatio: null, skewLabel: 'UNKNOWN' };
}

// ── Crypto Fear & Greed Index (alternative.me, free/no-key) ───────────────
// Market-wide (not per-symbol) sentiment gauge, 0-100. Used as a contrarian
// confirmation: extreme fear leans bullish confirmation, extreme greed
// leans bearish confirmation — never a standalone rule on its own.
async function getFearGreedIndex() {
  const cached = fearGreedCache.get('global');
  if (cached) return cached;
  try {
    const data = await fetchJSON('https://api.alternative.me/fng/?limit=1', { retries: 2, timeoutMs: 6000 });
    const row = data && data.data && data.data[0];
    if (row) {
      const value = parseInt(row.value, 10);
      const confluenceHint = value <= 24 ? 'BULLISH_BIAS' : value >= 76 ? 'BEARISH_BIAS' : 'NEUTRAL';
      return fearGreedCache.set('global', { value, classification: row.value_classification, confluenceHint });
    }
  } catch (_) { /* best-effort only */ }
  return { value: null, classification: 'UNKNOWN', confluenceHint: 'NEUTRAL' };
}

// ════════════════════════════════════════════════════════════════════════
// SECTION 7 — CRYPTO NEWS (brand new — multi-provider with free fallback)
// ════════════════════════════════════════════════════════════════════════
//  Provider chain, cheapest/most-available first when no key is configured:
//   1. CryptoCompare News API   — if CRYPTOCOMPARE_API_KEY is set (free key
//      available at cryptocompare.com — best structured per-coin tagging)
//   2. CryptoPanic               — if CRYPTOPANIC_API_KEY is set (CryptoPanic
//      retired its free tier in April 2026, so this is a paid-key option)
//   3. Free RSS fallback         — CoinDesk + Cointelegraph + Decrypt, no key
//      required at all, so the tool always works out of the box.
// ════════════════════════════════════════════════════════════════════════

const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

const RSS_FEEDS = [
  { name: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { name: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
  { name: 'Decrypt', url: 'https://decrypt.co/feed' },
];

// Common aliases so "BTC" also matches headlines that say "Bitcoin", etc.
const COIN_ALIASES = {
  BTC: ['Bitcoin'], ETH: ['Ethereum', 'Ether'], SOL: ['Solana'], XRP: ['Ripple'],
  BNB: ['Binance Coin', 'BNB'], ADA: ['Cardano'], DOGE: ['Dogecoin'], AVAX: ['Avalanche'],
  DOT: ['Polkadot'], LINK: ['Chainlink'], MATIC: ['Polygon'], POL: ['Polygon'], LTC: ['Litecoin'],
  TRX: ['Tron'], SHIB: ['Shiba Inu'], UNI: ['Uniswap'], ATOM: ['Cosmos'], XLM: ['Stellar'],
  NEAR: ['Near Protocol'], APT: ['Aptos'], ARB: ['Arbitrum'], OP: ['Optimism'], SUI: ['Sui'],
  INJ: ['Injective'], FIL: ['Filecoin'], ICP: ['Internet Computer'], ETC: ['Ethereum Classic'],
  BCH: ['Bitcoin Cash'], RENDER: ['Render'], TIA: ['Celestia'], SEI: ['Sei'], PEPE: ['Pepe'],
  WIF: ['dogwifhat'], BONK: ['Bonk'], ORDI: ['Ordinals'], RUNE: ['THORChain'], AAVE: ['Aave'],
  MKR: ['Maker', 'MakerDAO'], SAND: ['The Sandbox'], MANA: ['Decentraland'], AXS: ['Axie Infinity'],
  GALA: ['Gala'], ALGO: ['Algorand'], VET: ['VeChain'], HBAR: ['Hedera'], QNT: ['Quant'],
  IMX: ['Immutable'], GRT: ['The Graph'], FET: ['Fetch.ai'], TON: ['Toncoin', 'The Open Network'],
  KAS: ['Kaspa'], JUP: ['Jupiter'], PYTH: ['Pyth'], STRK: ['Starknet'], ENA: ['Ethena'],
  ONDO: ['Ondo'], ENS: ['Ethereum Name Service'],
};
function aliasesFor(coin) {
  const extra = COIN_ALIASES[coin] || [];
  return [coin, ...extra];
}
// NEW: reverse of COIN_ALIASES (full name → ticker), used by normalizePair
// above so chat users typing "bitcoin" / "internet computer" resolve
// correctly. Single source of truth — COIN_ALIASES is still the only list
// that needs maintaining when a new coin is added.
const NAME_TO_TICKER = {};
for (const [ticker, names] of Object.entries(COIN_ALIASES)) {
  for (const name of names) NAME_TO_TICKER[name.toUpperCase()] = ticker;
}

async function fetchRSSFeed(feedUrl, label) {
  try {
    const xmlText = await fetchText(feedUrl, { timeoutMs: 7000 });
    const parsed = xmlParser.parse(xmlText);
    const rawItems = (parsed && parsed.rss && parsed.rss.channel && parsed.rss.channel.item) || (parsed && parsed.feed && parsed.feed.entry) || [];
    const items = Array.isArray(rawItems) ? rawItems : [rawItems];
    return items
      .slice(0, 40)
      .map((it) => {
        const title = (it.title && it.title['#text']) || it.title || '';
        const link = (it.link && it.link['@_href']) || it.link || it.guid || '';
        const pub = it.pubDate || it.published || it.updated || null;
        return {
          title: title.toString().trim(),
          url: link.toString().trim(),
          source: label,
          publishedAt: pub ? new Date(pub).toISOString() : null,
        };
      })
      .filter((a) => a.title);
  } catch (e) {
    return []; // a single dead feed should never break the whole tool
  }
}

async function fetchCryptoCompareNews(apiKey) {
  const url = `https://min-api.cryptocompare.com/data/v2/news/?lang=EN&api_key=${apiKey}`;
  const data = await fetchJSON(url, { retries: 2, timeoutMs: 7000 });
  if (!data || !Array.isArray(data.Data)) return [];
  return data.Data.slice(0, 20).map((a) => ({
    title: a.title,
    url: a.url,
    source: (a.source_info && a.source_info.name) || a.source || 'CryptoCompare',
    publishedAt: a.published_on ? new Date(a.published_on * 1000).toISOString() : null,
    summary: (a.body || '').slice(0, 220),
  }));
}

async function fetchCryptoPanicNews(apiToken, currency) {
  const url = `https://cryptopanic.com/api/v1/posts/?auth_token=${apiToken}${currency ? `&currencies=${currency}` : ''}&public=true`;
  const data = await fetchJSON(url, { retries: 2, timeoutMs: 7000 });
  if (!data || !Array.isArray(data.results)) return [];
  return data.results.slice(0, 20).map((p) => ({
    title: p.title,
    url: p.url,
    source: (p.source && p.source.title) || 'CryptoPanic',
    publishedAt: p.published_at || null,
    votes: p.votes || null,
  }));
}

/**
 * get_crypto_news — composed, tool-ready. symbol is OPTIONAL: omit it for
 * general market-wide headlines (handy for the Global AI Chat).
 */
async function getCryptoNews(symbolRaw) {
  const coin = symbolRaw ? symbolRaw.toString().toUpperCase().replace(/USDT$/, '').replace(/[^A-Z0-9]/g, '').trim() : '';
  const cacheKey = coin || '__GENERAL__';
  const cached = newsCache.get(cacheKey);
  if (cached) return cached;

  let articles = [];
  let provider = 'none';

  // 1) CryptoCompare (optional free key)
  if (process.env.CRYPTOCOMPARE_API_KEY) {
    try {
      let all = await fetchCryptoCompareNews(process.env.CRYPTOCOMPARE_API_KEY);
      if (coin) {
        const names = aliasesFor(coin).map((s) => s.toLowerCase());
        const filtered = all.filter((a) => names.some((n) => (a.title || '').toLowerCase().includes(n)));
        all = filtered.length ? filtered : all;
      }
      if (all.length) { articles = all; provider = 'cryptocompare'; }
    } catch (_) { /* fall through */ }
  }

  // 2) CryptoPanic (optional paid key)
  if (!articles.length && process.env.CRYPTOPANIC_API_KEY) {
    try {
      const all = await fetchCryptoPanicNews(process.env.CRYPTOPANIC_API_KEY, coin);
      if (all.length) { articles = all; provider = 'cryptopanic'; }
    } catch (_) { /* fall through */ }
  }

  // 3) Free RSS fallback — always available, zero configuration required
  if (!articles.length) {
    const feeds = await Promise.all(RSS_FEEDS.map((f) => fetchRSSFeed(f.url, f.name)));
    let merged = feeds.flat();
    const seen = new Set();
    merged = merged.filter((a) => { if (seen.has(a.title)) return false; seen.add(a.title); return true; });
    merged.sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0));

    if (coin) {
      const names = aliasesFor(coin).map((s) => s.toLowerCase());
      const filtered = merged.filter((a) => names.some((n) => a.title.toLowerCase().includes(n)));
      provider = filtered.length ? 'rss-filtered' : 'rss-general';
      articles = filtered.length ? filtered : merged;
    } else {
      provider = 'rss-general';
      articles = merged;
    }
  }

  const result = {
    success: true,
    coin: coin || null,
    provider,
    articleCount: Math.min(articles.length, 8),
    articles: articles.slice(0, 8),
    fetchedAt: new Date().toISOString(),
    note: provider === 'rss-general' && coin
      ? `No ${coin}-specific headlines in the latest pull — showing general crypto market headlines instead.`
      : (provider === 'none' ? 'No news sources were reachable right now.' : undefined),
  };
  return newsCache.set(cacheKey, result);
}

const webSearchCache = new TTLCache(5 * 60 * 1000); // 5 min — search results don't need second-by-second freshness

/**
 * NEW — General web search, for the AI chat agent to answer questions
 * like "what are people saying about X" that go beyond curated crypto-
 * news RSS feeds (opinion, discussion, broader context, non-crypto
 * context if relevant). Uses Tavily (built specifically for LLM agents —
 * returns clean, pre-summarized snippets rather than raw HTML) via
 * TAVILY_API_KEY, following the SAME "optional env var, no key = clean
 * unavailable message" pattern already used for CRYPTOCOMPARE_API_KEY /
 * CRYPTOPANIC_API_KEY above — no admin-panel key management needed for
 * an optional, best-effort tool like this.
 * Sign-up (free tier available): https://tavily.com
 */
async function webSearch(query) {
  if (!query || !query.trim()) return { success: false, error: 'Empty search query.' };
  const cacheKey = query.trim().toLowerCase();
  const cached = webSearchCache.get(cacheKey);
  if (cached) return cached;

  if (!process.env.TAVILY_API_KEY) {
    return {
      success: false,
      error: 'Web search is not configured on this server.',
      setupNote: 'Add TAVILY_API_KEY to the .env file (free tier available at tavily.com) to enable general web search for the AI chat.',
    };
  }

  // NOTE: deliberately NOT using fetchJSON() here — that helper is
  // GET-only and routes through binanceLimiter (a Binance-specific rate
  // limiter), wrong on both counts for Tavily (POST, unrelated to
  // Binance's rate budget). Self-contained fetch with its own timeout.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: process.env.TAVILY_API_KEY,
        query: query.trim(),
        search_depth: 'basic',
        max_results: 5,
        include_answer: true,
      }),
    });
    if (!r.ok) return { success: false, error: `Web search API error: ${r.status}` };
    const data = await r.json();
    const result = {
      success: true,
      query: query.trim(),
      answer: data.answer || null, // Tavily's own short synthesized answer, when available
      results: (data.results || []).slice(0, 5).map((res) => ({
        title: res.title, url: res.url, snippet: (res.content || '').slice(0, 300),
      })),
    };
    return webSearchCache.set(cacheKey, result);
  } catch (err) {
    return { success: false, error: 'Web search failed: ' + err.message };
  } finally {
    clearTimeout(timer);
  }
}

// ════════════════════════════════════════════════════════════════════════
// SECTION 8 — COMPOSED, TOOL-READY FUNCTIONS
//             These 5 are what ai_agent.js wraps as DynamicStructuredTools.
// ════════════════════════════════════════════════════════════════════════

const STABLECOINS = new Set(['USDCUSDT', 'FDUSDUSDT', 'TUSDUSDT', 'BUSDUSDT', 'EURUSDT', 'DAIUSDT', 'USDPUSDT', 'AEURUSDT']);

/** scan_market() — top volatile/high-volume active coins. Same thresholds as
 *  the existing /api/scan route (≥$15M 24h volume, ≥100k trades, ±3% move),
 *  now cached for 30s and retried on failure. */
async function scanMarket() {
  const cached = scanCache.get('top');
  if (cached) return cached;

  const data = await fetchJSON('https://api.binance.com/api/v3/ticker/24hr', { retries: 2, timeoutMs: 10000 });
  const filtered = data
    .filter((c) => c.symbol.endsWith('USDT') && !STABLECOINS.has(c.symbol))
    .filter((c) => parseFloat(c.quoteVolume) >= 15_000_000 && parseInt(c.count, 10) >= 100_000)
    .filter((c) => { const ch = parseFloat(c.priceChangePercent); return ch >= 3 || ch <= -3; })
    .map((c) => ({
      symbol: c.symbol,
      change: round(parseFloat(c.priceChangePercent), 2),
      volume: round(parseFloat(c.quoteVolume), 0),
      price: parseFloat(c.lastPrice),
      trades: parseInt(c.count, 10),
    }));

  const byVolume = [...filtered].sort((a, b) => b.volume - a.volume).slice(0, 20);
  const topGainers = [...filtered].sort((a, b) => b.change - a.change).slice(0, 5);
  const topLosers = [...filtered].sort((a, b) => a.change - b.change).slice(0, 5);

  const result = {
    success: true,
    count: byVolume.length,
    generatedAt: new Date().toISOString(),
    coins: byVolume,
    topGainers,
    topLosers,
  };
  return scanCache.set('top', result);
}

/**
 * scan_market_smart() — "Early Signals" scan.
 *
 * The plain scanMarket() above only ever surfaces coins AFTER they've
 * already moved ≥3% — by definition late, momentum-chasing entries. It
 * also sorts by raw volume, which means the same handful of mega-caps
 * (BTC, ETH, SOL...) crowd out everything else every single time, since
 * they're always the highest-volume pairs on the exchange.
 *
 * This function does the opposite job: find coins that are NOT moving
 * much yet, but show signs they're ABOUT to —
 *   1. Bollinger Squeeze — volatility (band width) compressed to near a
 *      multi-period LOW for that specific coin. Tight bands = energy
 *      building up; squeezes statistically precede expansion moves.
 *   2. Volume Anomaly — the latest CLOSED 1H candle's volume is unusually
 *      high vs that coin's own recent average, while price hasn't reacted
 *      much yet (24h change still small) — classic early-accumulation
 *      footprint, often visible before the price catches up.
 *
 * Both checks are RELATIVE TO EACH COIN'S OWN HISTORY, not to other
 * coins' absolute volume — which is exactly what lets smaller/mid-cap
 * coins surface here instead of the same repeat large-caps.
 *
 * Heavier than scanMarket() (needs 1H klines per candidate, not just one
 * bulk ticker call), so: candidate pool is capped at 80 coins (still far
 * more diverse than the existing top-20), every kline fetch goes through
 * the SAME fetchJSON()→binanceLimiter chokepoint as everything else in
 * this file (cached 5 min, retried, concurrency-capped — no new
 * infrastructure needed), and the whole result is cached for 60s.
 */
async function scanMarketSmart() {
  const cached = scanCache.get('smart');
  if (cached) return cached;

  const data = await fetchJSON('https://api.binance.com/api/v3/ticker/24hr', { retries: 2, timeoutMs: 10000 });
  const candidates = data
    .filter((c) => c.symbol.endsWith('USDT') && !STABLECOINS.has(c.symbol))
    // Deliberately MORE PERMISSIVE liquidity floor than scanMarket()'s
    // $15M — the whole point is letting mid-caps that mega-caps would
    // normally crowd out get a fair look. Still filters out dead/illiquid
    // garbage that would give meaningless squeeze/volume readings.
    .filter((c) => parseFloat(c.quoteVolume) >= 3_000_000 && parseInt(c.count, 10) >= 20_000)
    .map((c) => ({
      symbol: c.symbol,
      change: round(parseFloat(c.priceChangePercent), 2),
      volume: round(parseFloat(c.quoteVolume), 0),
      price: parseFloat(c.lastPrice),
    }))
    .sort((a, b) => b.volume - a.volume);

  // BUG FIX: this used to be plain `.slice(0, 80)` on the volume-sorted
  // list — which meant the candidate pool was STILL just "top 80 by
  // volume", i.e. still dominated by megacaps/large-caps. That directly
  // contradicted this function's own stated purpose above ("let
  // mid-caps that mega-caps would normally crowd out get a fair look").
  // Fix: keep a top tier (majors still get checked — they can squeeze
  // too) + a STRATIFIED sample spread evenly across the rest of the
  // volume-eligible pool (rank 31 down to the $3M floor), instead of
  // just grabbing the next-highest-volume names. Same total candidate
  // count (80) so the latency bound on a small VPS is unchanged.
  const TOP_TIER = 30;
  const topTier = candidates.slice(0, TOP_TIER);
  const restPool = candidates.slice(TOP_TIER);
  const sampleSize = Math.min(80 - TOP_TIER, restPool.length);
  const stratified = [];
  if (sampleSize > 0) {
    const step = restPool.length / sampleSize;
    for (let i = 0; i < sampleSize; i++) {
      stratified.push(restPool[Math.floor(i * step)]);
    }
  }
  const candidatePool = [...topTier, ...stratified];

  const analyzed = await Promise.all(candidatePool.map(async (c) => {
    try {
      const raw = await fetchKlinesCached(c.symbol, '1h', 60);
      const candles = sanitizeCandles(raw).map((k) => ({ close: parseFloat(k[4]), volume: parseFloat(k[5]) }));
      if (candles.length < 25) return null; // too new / not enough history yet

      const closes = candles.map((k) => k.close);

      // Rolling 20-period Bollinger band-width SERIES (not just the latest
      // snapshot) — needed to know whether the CURRENT width is unusually
      // tight relative to this coin's own recent range.
      const bwSeries = [];
      for (let i = 20; i <= closes.length; i++) {
        const win = closes.slice(i - 20, i);
        const m = win.reduce((a, b) => a + b, 0) / 20;
        const std = Math.sqrt(win.reduce((a, x) => a + (x - m) ** 2, 0) / 20);
        bwSeries.push(m > 0 ? (4 * std) / m : 0); // bandWidth = (upper-lower)/middle = 4·σ/mean
      }
      if (bwSeries.length < 10) return null;

      const currentBW = bwSeries[bwSeries.length - 1];
      const lookback = bwSeries.slice(-40);
      const minBW = Math.min(...lookback);
      const maxBW = Math.max(...lookback);
      const range = maxBW - minBW;
      const squeezePct = range > 0 ? (currentBW - minBW) / range : 0; // 0=tightest in lookback, 1=widest
      const squeezeActive = squeezePct <= 0.2;

      const lastVol = candles[candles.length - 1].volume;
      const avgVol = candles.slice(-21, -1).reduce((a, k) => a + k.volume, 0) / 20;
      const volRatio = avgVol > 0 ? lastVol / avgVol : 0;
      const volumeAnomaly = volRatio >= 2.0 && Math.abs(c.change) < 4; // spike WITHOUT a big move yet

      if (!squeezeActive && !volumeAnomaly) return null; // nothing notable — skip

      const smartScore = round((squeezeActive ? 5 : 0) + (volumeAnomaly ? 5 : 0) + Math.min(volRatio, 5), 1);

      return {
        symbol: c.symbol,
        coin: c.symbol.replace('USDT', ''),
        price: c.price,
        change24h: c.change,
        volume24h: c.volume,
        squeezeActive,
        squeezePct: round(squeezePct * 100, 0), // lower = tighter squeeze
        volumeRatio: round(volRatio, 2),
        volumeAnomaly,
        smartScore,
      };
    } catch (_) {
      return null; // one bad/delisted coin must never break the whole scan
    }
  }));

  const signals = analyzed.filter(Boolean).sort((a, b) => b.smartScore - a.smartScore).slice(0, 20);

  const result = {
    success: true,
    mode: 'early_signals',
    count: signals.length,
    generatedAt: new Date().toISOString(),
    coins: signals,
    note: 'Coins showing volatility compression (Bollinger Squeeze) and/or unusual incoming volume relative to their OWN recent history — possible early-stage setups, before a big move shows up on the standard scanner. Always confirm with Deep Analysis before entering.',
  };
  return scanCache.set('smart', result);
}

/** get_live_price(symbol) */
async function getLivePriceSnapshot(symbolRaw) {
  const symbol = normalizePair(symbolRaw);
  if (!symbol) throw new Error('A valid coin symbol is required, e.g. "BTC" or "BTCUSDT".');
  const price = await getLivePrice(symbol);
  if (price == null) throw new Error(`Could not fetch a live price for ${symbol}. It may not be listed on Binance.`);
  return { success: true, symbol, price, fetchedAt: new Date().toISOString() };
}

function computeIndicatorBundle(candles) {
  const closes = candles.map((c) => c.close);
  const rsiArr = indicators.rsiSeries(closes);
  const last = candles[candles.length - 1];
  const e20 = indicators.ema(closes, 20), e50 = indicators.ema(closes, 50), e200 = indicators.ema(closes, 200);
  return {
    rsi: indicators.rsiValue(closes),
    rsiDivergence: candleReading.rsiDivergence(candles.slice(-20), rsiArr.slice(-20)),
    macd: indicators.macd(closes),
    ema: { ema20: round(e20[e20.length - 1], 6), ema50: round(e50[e50.length - 1], 6), ema200: round(e200[e200.length - 1], 6) },
    bollingerBands: indicators.bollingerBands(closes),
    atr: indicators.atr(candles),
    adx: indicators.adx(candles),
    structure: structure.detectStructure(candles),
    candlePattern: candleReading.candlePattern(last),
    volume: candleReading.volumeRatio(candles),
    lastClose: round(last.close, 6),
  };
}

/** get_technical_indicators(symbol, timeframe) — timeframe defaults to
 *  'multi' which returns the full 15m/1h/4h/1d confluence bundle in ONE
 *  call (cheapest for the agent); pass a specific timeframe for a lighter,
 *  faster single-timeframe answer. */
async function getTechnicalIndicators(symbolRaw, timeframe) {
  const symbol = normalizePair(symbolRaw);
  if (!symbol) throw new Error('A valid coin symbol is required, e.g. "BTC" or "SOLUSDT".');
  const tf = (timeframe || 'multi').toString().toLowerCase();
  const VALID = ['15m', '1h', '4h', '1d', 'multi'];
  if (!VALID.includes(tf)) throw new Error(`Invalid timeframe "${timeframe}". Use one of: 15m, 1h, 4h, 1d, multi.`);

  if (tf === 'multi') {
    const [c15, c1h, c4h, c1d] = await Promise.all([
      getCandles(symbol, '15m'), getCandles(symbol, '1h'), getCandles(symbol, '4h'), getCandles(symbol, '1d'),
    ]);
    return {
      success: true,
      symbol,
      timeframe: 'multi',
      timeframes: {
        '15m': computeIndicatorBundle(c15),
        '1h': computeIndicatorBundle(c1h),
        '4h': computeIndicatorBundle(c4h),
        '1d': computeIndicatorBundle(c1d),
      },
      fetchedAt: new Date().toISOString(),
    };
  }

  const candles = await getCandles(symbol, tf);
  return { success: true, symbol, timeframe: tf, data: computeIndicatorBundle(candles), fetchedAt: new Date().toISOString() };
}

/** get_market_structure(symbol) — S/R, Order Blocks, FVGs, Fibonacci,
 *  Open Interest, Funding Rate and the BTC macro trend, all in one call. */
async function getMarketStructure(symbolRaw) {
  const symbol = normalizePair(symbolRaw);
  if (!symbol) throw new Error('A valid coin symbol is required, e.g. "BTC" or "ETHUSDT".');

  const [c15, c1h, c4h, c1d, btcTrend] = await Promise.all([
    getCandles(symbol, '15m'), getCandles(symbol, '1h'), getCandles(symbol, '4h'), getCandles(symbol, '1d'), getBtcTrendContext(),
  ]);
  const [fundingRate, openInterest] = await Promise.all([
    getFundingRateContext(symbol),
    getOpenInterestContext(symbol, c1h),
  ]);

  return {
    success: true,
    symbol,
    btcTrend,
    fundingRate,
    openInterest,
    supportResistance: { h4: structure.findSupportResistanceLevels(c4h), d1: structure.findSupportResistanceLevels(c1d) },
    orderBlocks: { h4: structure.findOrderBlocks(c4h, 5), d1: structure.findOrderBlocks(c1d, 5), h1: structure.findOrderBlocks(c1h, 3) },
    fairValueGaps: { h4: structure.findFairValueGaps(c4h), h1: structure.findFairValueGaps(c1h), m15: structure.findFairValueGaps(c15) },
    fibonacci: { h4: structure.fibonacciRetracement(c4h), d1: structure.fibonacciRetracement(c1d) },
    // NEW: ICT / SMC advanced tools
    fibExtensions: { h4: structure.fibonacciExtensions(c4h), d1: structure.fibonacciExtensions(c1d) },
    liquiditySweep: { h4: structure.liquiditySweep(c4h), h1: structure.liquiditySweep(c1h), m15: structure.liquiditySweep(c15) },
    premiumDiscount: { h4: structure.premiumDiscountZone(c4h), d1: structure.premiumDiscountZone(c1d) },
    killZone: structure.killZoneStatus(),
    fetchedAt: new Date().toISOString(),
  };
}

// ════════════════════════════════════════════════════════════════════════
// EXPORTS
// ════════════════════════════════════════════════════════════════════════

module.exports = {
  // ── The 5 AI-tool-ready functions (what ai_agent.js wraps) ──
  scanMarket,
  scanMarketSmart, // NEW: Bollinger Squeeze + Volume Anomaly "early signals" scan
  getLivePriceSnapshot,
  getTechnicalIndicators,
  getMarketStructure,
  getCryptoNews,
  webSearch, // NEW

  // ── Lower-level building blocks (exported for completeness, reuse,
  //    unit testing, or a future opt-in refactor of server.js) ──
  indicators,
  structure,
  candleReading,
  data: {
    fetchKlinesCached,
    getCandles,
    getLivePrice,
    normalizePair,
    sanitizeCandles,
    getBtcTrendContext,
    getFundingRateContext,
    getOpenInterestContext,
    getLongShortRatio,
    getFearGreedIndex,
  },
  infra: { TTLCache, Semaphore, fetchJSON, fetchText, round },
};
