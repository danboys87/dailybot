'use strict';
/**
 * Strategi DAILY spot long-only: candle 1D bullish + volume besar.
 *
 * Syarat sinyal BUY pada candle ke-i (candle yang SUDAH close), semuanya harus terpenuhi:
 *   1. Hijau (close > open)
 *   2. Body besar (body >= bodyMinPct % dari range high-low)  ATAU  bullish engulfing (menelan body candle merah sebelumnya)
 *   3. Wick atas minim (upper wick <= upperWickMaxPct % dari range)
 *   4. Close > high candle sebelumnya
 *   5. Volume > rata-rata volume N candle sebelumnya (tidak termasuk candle sinyal) x volMult
 *
 * Risiko: stop loss = low candle sinyal - buffer. R = entry - stop. Take profit = entry + rr x R.
 * Trailing: tiap candle harian close, kalau low-nya lebih tinggi dari stop, stop naik ke (low - buffer). Stop tidak pernah turun.
 * Format candle: { time, open, high, low, close, volume } urut lama -> baru.
 */
const DEFAULT_CONFIG = {
  signal: {
    bodyMinPct: 60,                 // body >= 60% dari range
    upperWickMaxPct: 15,            // wick atas <= 15% dari range
    allowEngulfing: true,           // bullish engulfing boleh menggantikan syarat "body besar"
    requireCloseAbovePrevHigh: true,
    volLookback: 5,                 // rata-rata volume N candle sebelumnya
    volMult: 1.0,                   // volume sinyal harus > rata-rata x angka ini
  },
  risk: {
    stopBufferPct: 0.1,             // stop = low x (1 - 0.1%)
    rr: 2,                          // take profit di 2R
    maxStopPct: 0,                  // 0 = tanpa batas; mis. 15 = lewati sinyal kalau jarak stop > 15% dari entry
    trailing: true,                 // stop naik mengikuti low candle harian baru
    trailN: 1,                      // stop trailing = low TERENDAH dari N candle harian terakhir (1 = low candle itu sendiri)
    trailAfterR: 0,                 // trailing baru aktif setelah harga tertinggi >= entry + X x R (0 = langsung aktif)
  },
};

function deepMerge(base, extra) {
  const out = { ...base };
  for (const k of Object.keys(extra || {})) {
    const v = extra[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? deepMerge(base[k], v) : v;
  }
  return out;
}
const mergeConfig = (user) => deepMerge(DEFAULT_CONFIG, user || {});

// Evaluasi candle ke-i. Mengembalikan rincian tiap syarat supaya mudah ditampilkan di dashboard / alert.
function evaluate(k, i, userCfg) {
  const cfg = userCfg && userCfg.signal && userCfg.risk ? userCfg : mergeConfig(userCfg);
  const S = cfg.signal, R = cfg.risk, L = S.volLookback;
  const out = { ok: false };
  if (i < Math.max(1, L)) return out;
  const c = k[i], p = k[i - 1], range = c.high - c.low;
  if (!(range > 0) || !(c.open > 0)) return out;

  const green = c.close > c.open;
  const bodyPct = (Math.abs(c.close - c.open) / range) * 100;
  const wickPct = ((c.high - Math.max(c.open, c.close)) / range) * 100;
  const bigBody = bodyPct >= S.bodyMinPct;
  const engulf = !!S.allowEngulfing && p.close < p.open && c.open <= p.close && c.close >= p.open;
  const wickOk = wickPct <= S.upperWickMaxPct;
  const breakout = !S.requireCloseAbovePrevHigh || c.close > p.high;
  let vs = 0; for (let j = 1; j <= L; j++) vs += k[i - j].volume;
  const avgVol = vs / L;
  const volOk = avgVol > 0 && c.volume > avgVol * S.volMult;

  Object.assign(out, {
    time: c.time, close: c.close, low: c.low, green, bodyPct, wickPct, bigBody, engulf, wickOk, breakout, volOk,
    volRatio: avgVol > 0 ? c.volume / avgVol : 0,
    stop: c.low * (1 - R.stopBufferPct / 100),
  });
  out.ok = green && (bigBody || engulf) && wickOk && breakout && volOk;
  return out;
}

// Untuk bot: evaluasi candle close TERAKHIR. Kalau mau dipakai, buang candle yang belum close sebelum memanggil ini.
const evaluateLast = (candles, cfg) => evaluate(candles, candles.length - 1, cfg);

module.exports = { DEFAULT_CONFIG, mergeConfig, evaluate, evaluateLast };
