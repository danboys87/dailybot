'use strict';
/** Akses data publik Bitget spot (tanpa API key). Dipakai bot paper; nanti juga jadi dasar modul live. */
const BASE = 'https://api.bitget.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GRAN = { '1D': '1Dutc', '1h': '1h', '1m': '1min' }; // candle harian berbasis UTC: close 00:00 UTC = 07:00 WIB
const MS = { '1D': 864e5, '1h': 36e5, '1m': 6e4 };

// Retry 2x hanya untuk gagal jaringan / rate limit / error server. Error parameter (mis. 48001) langsung dilempar dengan err.code.
async function get(q) {
  for (let a = 0; ; a++) {
    let j;
    try {
      j = await (await fetch(BASE + q)).json();
    } catch (e) { // gagal jaringan atau respons bukan JSON: boleh retry
      if (a >= 2) throw e;
      await sleep(800 * (a + 1));
      continue;
    }
    if (j.code === '00000') return j.data;
    const err = new Error(j.msg || String(j.code));
    err.code = String(j.code);
    const retryable = err.code === '429' || /^5/.test(err.code) || /too many/i.test(j.msg || '');
    if (!retryable || a >= 2) throw err;
    await sleep(800 * (a + 1));
  }
}

// Semua ticker spot. chg24 = perubahan 24 jam bergulir (rasio, 0.05 = +5%).
async function tickers() {
  const d = await get('/api/v2/spot/market/tickers');
  return d.map((t) => ({
    symbol: t.symbol, last: +t.lastPr, ask: +t.askPr, bid: +t.bidPr,
    chg24: +t.change24h, volUsdt: +(t.usdtVolume || t.quoteVolume),
  }));
}

// Candle yang SUDAH close saja, urut lama -> baru. bar: '1D' | '1h' | '1m'
async function candles(symbol, bar = '1D', limit = 100) {
  const d = await get(`/api/v2/spot/market/candles?symbol=${symbol}&granularity=${GRAN[bar]}&limit=${limit}`);
  return d
    .map((r) => ({ time: +r[0], open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] }))
    .sort((a, b) => a.time - b.time)
    .filter((k) => k.time + MS[bar] <= Date.now());
}

// Metadata pair spot. Aset tokenized (saham/ETF) memakai baseCoin berawalan huruf kecil, mis. "rELVN".
async function symbols() {
  const d = await get('/api/v2/spot/public/symbols');
  return d.map((x) => ({ symbol: x.symbol, base: x.baseCoin, status: x.status }));
}

module.exports = { tickers, candles, symbols, MS, sleep };
