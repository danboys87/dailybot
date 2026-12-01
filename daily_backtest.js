'use strict';
/**
 * Backtest PORTOFOLIO strategi daily (lihat daily_strategy.js). Data: candle harian UTC Bitget spot (granularity 1Dutc).
 *
 *   node daily_backtest.js --bars 700                          (universe dari data/universe.json)
 *   node daily_backtest.js --pairs BTCUSDT,ETHUSDT,SOLUSDT --bars 700
 *   node daily_backtest.js --compare                           (bandingkan beberapa varian aturan)
 *   node daily_backtest.js --trades                            (cetak daftar trade)
 *   node daily_backtest.js --part 1/3 --bars 700               (HANYA unduh sepertiga daftar, lalu selesai)
 *
 * Opsi: --topn 20 (0 = tanpa filter top gainer)  --maxpos 3  --size 100 (USDT per trade)  --fee 0.001  --rr 2
 *       --maxstop 0 (mis. 15 = lewati sinyal kalau jarak stop > 15%)  --trail on|off  --body 60  --wick 15  --volmult 1
 *       --top 150 (batas peringkat universe)  --offline (jangan unduh, pakai CSV yang ada)  --refresh  --dir data
 *
 * Aturan eksekusi: sinyal dibaca di CLOSE candle harian (00:00 UTC = 07:00 WIB), order terisi di OPEN candle berikutnya
 * (praktis sama dengan membeli saat scan jam 07:00 WIB). Dalam satu candle yang menyentuh stop DAN TP, stop dianggap kena duluan
 * (konservatif). Gap melewati stop/TP terisi di harga open. Filter top gainer di backtest = peringkat perubahan close-ke-close
 * harian di antara koin dalam universe (di 00:00 UTC ini sama dengan perubahan 24 jam).
 *
 * CATATAN: universe backtest = koin yang ada di daftar (bukan seluruh pair Bitget), jadi "top 20" di sini lebih longgar/lebih
 * sempit dari bot nyata; dan daftar memakai top CoinGecko HARI INI (survivorship bias).
 */
const fs = require('fs'), path = require('path');
const { evaluate, mergeConfig } = require('./daily_strategy');

const DAY = 864e5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────── Data ─────────────
function loadCsv(file) {
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)) {
    const p = line.split(',');
    if (Number.isFinite(+p[0])) out.push({ time: +p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5] });
  }
  return out.sort((a, b) => a.time - b.time);
}
function saveCsv(file, candles) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ['time,open,high,low,close,volume', ...candles.map((k) => [k.time, k.open, k.high, k.low, k.close, k.volume].join(','))].join('\n'));
}
// Bitget spot v2 history-candles, maks 200 per request, mundur memakai endTime. Baris: [ts, open, high, low, close, baseVol, usdtVol, quoteVol]
async function fetchBitget(symbol, total) {
  const out = [];
  let end = Date.now();
  while (out.length < total) {
    const url = `https://api.bitget.com/api/v2/spot/market/history-candles?symbol=${symbol}&granularity=1Dutc&endTime=${end}&limit=200`;
    let j;
    for (let a = 0; ; a++) {
      try { j = await (await fetch(url)).json(); if (j.code !== '00000') throw new Error(j.msg || j.code); break; }
      catch (e) { if (a >= 2) throw e; await sleep(1000 * (a + 1)); }
    }
    const rows = j.data || [];
    if (!rows.length) break;
    for (const r of rows) out.push({ time: +r[0], open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] });
    const oldest = Math.min(...rows.map((r) => +r[0]));
    if (oldest >= end) break;
    end = oldest;
    await sleep(150);
  }
  return [...new Map(out.map((k) => [k.time, k])).values()].sort((a, b) => a.time - b.time).filter((k) => k.time + DAY <= Date.now()); // buang candle yang belum close
}
const fileOf = (dir, s) => path.join(dir, `${s}-1D-bitget.csv`);
const metaOf = (dir, s) => path.join(dir, `${s}-1D-bitget.meta.json`);
function needsDownload(s, bars, dir, refresh) {
  if (refresh || !fs.existsSync(fileOf(dir, s))) return true;
  let req = 0; try { req = JSON.parse(fs.readFileSync(metaOf(dir, s), 'utf8')).requested; } catch { /* tanpa catatan */ }
  return req < bars;
}
async function getCandles(s, bars, dir, refresh, offline) {
  if (offline || !needsDownload(s, bars, dir, refresh)) return fs.existsSync(fileOf(dir, s)) ? loadCsv(fileOf(dir, s)) : [];
  try {
    const c = await fetchBitget(s, bars);
    if (c.length) { saveCsv(fileOf(dir, s), c); fs.writeFileSync(metaOf(dir, s), JSON.stringify({ requested: bars, got: c.length })); }
    return c;
  } catch (e) { if (fs.existsSync(fileOf(dir, s))) return loadCsv(fileOf(dir, s)); throw e; }
}
const prepCoin = (pair, k) => ({ pair, k, t: k.map((x) => x.time), idx: new Map(k.map((x, i) => [x.time, i])) });

// ───────────── Simulasi portofolio ─────────────
function simulate(coins, userCfg, o) {
  const cfg = mergeConfig(userCfg), R = cfg.risk, warm = Math.max(2, cfg.signal.volLookback);
  const { maxPos, size, fee, topN } = o, slip = o.slip || 0, rankBy = o.rankBy || 'gainer';
  const byPair = new Map(coins.map((c) => [c.pair, c]));
  const times = [...new Set(coins.flatMap((c) => c.t))].sort((a, b) => a - b).filter((T) => (o.fromT == null || T >= o.fromT) && (o.toT == null || T < o.toT));

  // peringkat top gainer per hari (perubahan close vs close kemarin)
  const rankAt = new Map();
  for (const T of times) {
    const arr = [];
    for (const c of coins) { const i = c.idx.get(T); if (i > 0) arr.push({ pair: c.pair, chg: c.k[i].close / c.k[i - 1].close - 1 }); }
    arr.sort((a, b) => b.chg - a.chg);
    rankAt.set(T, new Map(arr.map((x, r) => [x.pair, r + 1])));
  }

  let realized = 0, peak = 0, maxDD = 0, signals = 0, noSlot = 0, wide = 0, pend = new Map();
  const pos = new Map(), trades = [];
  const tpLabel = `Take profit ${R.rr}R`;

  const exit = (p, px0, T, why) => {
    const px = why === tpLabel || why === 'Akhir data' ? px0 : px0 * (1 - slip); // TP = order limit (tanpa slippage); stop = market (kena slippage)
    const pnl = p.qty * px * (1 - fee) - p.cost;
    realized += pnl; pos.delete(p.pair);
    trades.push({ pair: p.pair, entryT: p.entryT, exitT: T, entry: p.entry, stop0: p.stop0, exit: px, why, pnl, r: pnl / p.riskUsdt, stopPct: p.stopPct, days: Math.round((T - p.entryT) / DAY) + 1 });
  };

  for (const T of times) {
    // 1) order dari close kemarin terisi di open hari ini
    for (const [pair, pd] of pend) {
      const c = byPair.get(pair), i = c.idx.get(T);
      if (i === undefined || pos.has(pair)) continue;
      const entry = c.k[i].open * (1 + slip), risk = entry - pd.stop;
      if (!(risk > 0)) continue; // open sudah di bawah stop
      const stopPct = (risk / entry) * 100;
      if (R.maxStopPct > 0 && stopPct > R.maxStopPct) { wide++; continue; }
      pos.set(pair, { pair, entry, stop0: pd.stop, stop: pd.stop, tp: entry + R.rr * risk, qty: (size * (1 - fee)) / entry, cost: size, riskUsdt: (size * stopPct) / 100, stopPct, entryT: T, trailed: false, last: entry, hi: entry, i0: i, risk0: risk });
    }
    pend = new Map();

    // 2) stop / TP intrabar, lalu trailing di close
    for (const p of [...pos.values()]) {
      const c = byPair.get(p.pair), i = c.idx.get(T); if (i === undefined) continue;
      const k = c.k[i], sl = p.trailed ? 'Trailing stop' : 'Stop loss';
      if (k.open <= p.stop) exit(p, k.open, T, sl);
      else if (k.open >= p.tp) exit(p, k.open, T, tpLabel);
      else if (k.low <= p.stop) exit(p, p.stop, T, sl);       // stop dicek lebih dulu kalau stop dan TP sama-sama tersentuh
      else if (k.high >= p.tp) exit(p, p.tp, T, tpLabel);
      else {
        p.hi = Math.max(p.hi, k.high);
        if (R.trailing && p.hi >= p.entry + (R.trailAfterR || 0) * p.risk0) {
          let lw = Infinity; for (let j = Math.max(0, i - (R.trailN || 1) + 1); j <= i; j++) lw = Math.min(lw, c.k[j].low);
          const ns = lw * (1 - R.stopBufferPct / 100); if (ns > p.stop) { p.stop = ns; p.trailed = true; }
        }
      }
    }

    // 3) nilai portofolio di close (mark-to-market), drawdown dalam USDT
    let unreal = 0;
    for (const p of pos.values()) { const c = byPair.get(p.pair), i = c.idx.get(T); if (i !== undefined) p.last = c.k[i].close; unreal += p.qty * p.last * (1 - fee) - p.cost; }
    const eq = realized + unreal; peak = Math.max(peak, eq); maxDD = Math.max(maxDD, peak - eq);

    // 4) sinyal di close: filter top gainer, evaluasi candle, urut peringkat, isi slot kosong
    const rk = rankAt.get(T), cands = [];
    for (const c of coins) {
      const i = c.idx.get(T); if (i === undefined || i < warm || pos.has(c.pair)) continue;
      const rank = rk.get(c.pair); if (!rank || (topN > 0 && rank > topN)) continue;
      const e = evaluate(c.k, i, cfg); if (!e.ok) continue;
      signals++; cands.push({ pair: c.pair, rank, stop: e.stop, vr: e.volRatio, sp: (c.k[i].close - e.stop) / c.k[i].close });
    }
    cands.sort((a, b) => (rankBy === 'volume' ? b.vr - a.vr : rankBy === 'stop' ? a.sp - b.sp : 0) || a.rank - b.rank);
    const slots = Math.max(0, maxPos - pos.size);
    cands.forEach((x, n) => { if (n < slots) pend.set(x.pair, { stop: x.stop }); else noSlot++; });
  }
  for (const p of [...pos.values()]) exit(p, p.last, times[times.length - 1], 'Akhir data');

  const w = trades.filter((t) => t.pnl > 0), gp = w.reduce((a, t) => a + t.pnl, 0), gl = Math.abs(trades.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0));
  const n = trades.length, cap = maxPos * size, cnt = (f) => trades.filter(f).length;
  return {
    trades: n, winRate: n ? (w.length / n) * 100 : 0, totalPnl: realized, retOnCap: (realized / cap) * 100,
    avgR: n ? trades.reduce((a, t) => a + t.r, 0) / n : 0, pf: gl ? gp / gl : gp ? Infinity : 0,
    maxDD: maxDD, ddPct: (maxDD / cap) * 100, avgStopPct: n ? trades.reduce((a, t) => a + t.stopPct, 0) / n : 0, avgDays: n ? trades.reduce((a, t) => a + t.days, 0) / n : 0,
    tp: cnt((t) => t.why === tpLabel), sl: cnt((t) => t.why === 'Stop loss'), trl: cnt((t) => t.why === 'Trailing stop'), signals, noSlot, wide, list: trades,
  };
}
const times_mid = (coins) => { const ts = [...new Set(coins.flatMap((c) => c.t))].sort((a, b) => a - b); return ts[Math.floor(ts.length / 2)]; };
const r2 = (v) => (Number.isFinite(v) ? +v.toFixed(2) : v);
const fmt = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'list').map(([k, v]) => [k, r2(v)]));
const dstr = (t) => new Date(t).toISOString().slice(0, 10);

// ───────────── CLI ─────────────
async function main() {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
  const dir = opt('dir', 'data'), bars = +opt('bars', 700), refresh = args.includes('--refresh'), offline = args.includes('--offline');
  const base = { maxPos: +opt('maxpos', 3), size: +opt('size', 100), fee: +opt('fee', 0.001), topN: +opt('topn', 20), slip: +opt('slip', 0) / 100, rankBy: opt('rank', 'gainer') };
  const baseCfg = {
    signal: { bodyMinPct: +opt('body', 60), upperWickMaxPct: +opt('wick', 15), volMult: +opt('volmult', 1) },
    risk: { rr: +opt('rr', 2), maxStopPct: +opt('maxstop', 0), trailing: opt('trail', 'on') !== 'off', trailN: +opt('trailn', 1), trailAfterR: +opt('trailafter', 0) },
  };

  let symbols;
  if (opt('pairs', null)) symbols = opt('pairs').split(',').map((s) => s.trim().toUpperCase().replace('-', ''));
  else {
    const uf = path.join(dir, 'universe.json');
    if (!fs.existsSync(uf)) { console.log(`Tidak ada ${uf}. Pakai --pairs BTCUSDT,ETHUSDT,... atau salin universe.json ke folder ${dir}`); return; }
    let list = JSON.parse(fs.readFileSync(uf, 'utf8')).pairs;
    if (opt('top', null)) list = list.filter((x) => x.rank <= +opt('top'));
    symbols = list.map((x) => x.pair.replace('-', ''));
  }

  const part = opt('part', null);
  if (part) {
    const [pi, pn] = part.split('/').map(Number);
    if (!(pi >= 1 && pn >= 1 && pi <= pn)) { console.log('Format --part salah, contoh: --part 1/3'); return; }
    const a = Math.floor(((pi - 1) * symbols.length) / pn), b = Math.floor((pi * symbols.length) / pn), sub = symbols.slice(a, b);
    console.log(`Bagian ${pi}/${pn}: koin ke-${a + 1} s/d ${b} dari ${symbols.length} (hanya mengunduh, ${bars} candle harian)`);
    for (let n = 0; n < sub.length; n++) {
      process.stdout.write(`[${n + 1}/${sub.length}] ${sub[n]} ... `);
      try { console.log(`${(await getCandles(sub[n], bars, dir, refresh, false)).length} candle`); } catch (e) { console.log('gagal: ' + e.message); }
    }
    console.log(pi < pn ? `\nLanjut: node daily_backtest.js --part ${pi + 1}/${pn} --bars ${bars}` : '\nSemua bagian selesai. Jalankan tanpa --part untuk backtest.');
    return;
  }

  const coins = [];
  for (let n = 0; n < symbols.length; n++) {
    process.stdout.write(`[${n + 1}/${symbols.length}] ${symbols[n]} ... `);
    try {
      const k = await getCandles(symbols[n], bars, dir, refresh, offline);
      if (k.length < 60) { console.log(`dilewati (${k.length} candle)`); continue; }
      coins.push(prepCoin(symbols[n], k)); console.log(`${k.length} candle`);
    } catch (e) { console.log('gagal: ' + e.message); }
  }
  if (coins.length < 2) { console.log('Data kurang dari 2 koin.'); return; }
  const t0 = Math.min(...coins.map((c) => c.t[0])), t1 = Math.max(...coins.map((c) => c.t.at(-1)));
  console.log(`\n${coins.length} koin | ${dstr(t0)} s/d ${dstr(t1)} (${Math.round((t1 - t0) / DAY)} hari) | maks ${base.maxPos} posisi x ${base.size} USDT | fee ${base.fee * 100}%/sisi | top gainer ${base.topN || 'off'} | RR ${baseCfg.risk.rr} | trailing ${baseCfg.risk.trailing ? 'on' : 'off'}`);
  console.log('Catatan: universe = daftar koin ini saja; top CoinGecko hari ini (survivorship bias); hasil dari data daily berisi sedikit trade, jangan terlalu percaya.');

  if (args.includes('--split')) {
    const mid = times_mid(coins), table = {};
    const cfg = baseCfg;
    table['Seluruh periode'] = fmt(simulate(coins, cfg, base));
    table[`Paruh 1 (s/d ${dstr(mid)})`] = fmt(simulate(coins, cfg, { ...base, toT: mid }));
    table[`Paruh 2 (dari ${dstr(mid)})`] = fmt(simulate(coins, cfg, { ...base, fromT: mid }));
    console.table(table);
    console.log('Kalau hasil paruh 1 dan paruh 2 sangat berbeda (apalagi satu negatif), edge-nya tidak stabil.');
    return;
  }
  const COMPARE2 = [
      ['Dasar (sesuai strategi)', {}, {}],
      ['Slippage 0.3% (entry+stop)', { slip: 0.003 }, {}],
      ['Slippage 0.5% (entry+stop)', { slip: 0.005 }, {}],
      ['Prioritas slot: lonjakan volume', { rankBy: 'volume' }, {}],
      ['Prioritas slot: stop terdekat', { rankBy: 'stop' }, {}],
      ['Trailing = low terendah 2 hari', {}, { risk: { trailN: 2 } }],
      ['Trailing = low terendah 3 hari', {}, { risk: { trailN: 3 } }],
      ['Trailing aktif setelah +1R', {}, { risk: { trailAfterR: 1 } }],
      ['Trailing 2 hari, aktif setelah +1R', {}, { risk: { trailN: 2, trailAfterR: 1 } }],
  ];
  if (args.includes('--compare') || args.includes('--compare2')) {
    const V = args.includes('--compare2') ? COMPARE2 : [
      ['Dasar (sesuai strategi)', {}, {}],
      ['Tanpa trailing', {}, { risk: { trailing: false } }],
      ['Tanpa filter top gainer', { topN: 0 }, {}],
      ['Top 10 gainer', { topN: 10 }, {}],
      ['RR 1.5', {}, { risk: { rr: 1.5 } }],
      ['RR 3', {}, { risk: { rr: 3 } }],
      ['Batas stop maks 15%', {}, { risk: { maxStopPct: 15 } }],
      ['Hanya body besar (tanpa engulfing)', {}, { signal: { allowEngulfing: false } }],
      ['Volume > 1.5x rata-rata', {}, { signal: { volMult: 1.5 } }],
    ];
    const table = {};
    for (const [name, ov, cv] of V) {
      const cfg = { signal: { ...baseCfg.signal, ...(cv.signal || {}) }, risk: { ...baseCfg.risk, ...(cv.risk || {}) } };
      table[name] = fmt(simulate(coins, cfg, { ...base, ...ov }));
    }
    console.table(table);
  } else {
    const res = simulate(coins, baseCfg, base);
    console.table({ Hasil: fmt(res) });
    if (args.includes('--trades')) {
      console.table(res.list.map((t) => ({ pair: t.pair, masuk: dstr(t.entryT), keluar: dstr(t.exitT), entry: t.entry, stop: r2(t.stop0), keluarHarga: t.exit, alasan: t.why, R: r2(t.r), pnlUsdt: r2(t.pnl), stopPct: r2(t.stopPct) })));
    }
  }
  console.log('Kolom: retOnCap = total PnL / (maxpos x size) %, avgR = rata-rata R per trade, maxDD dalam USDT (ddPct = % dari modal terpakai), tp/sl/trl = jumlah keluar via TP / stop awal / trailing stop, noSlot = sinyal tanpa slot, wide = sinyal dilewati karena stop terlalu jauh.');
}
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { simulate, prepCoin, getCandles, fetchBitget, loadCsv };
