'use strict';
/**
 * Bot screener DAILY, Bitget spot, long only. Mode PAPER: mencatat posisi virtual, TIDAK mengirim order ke exchange.
 *
 * Jalankan : node daily_bot.js   ->  buka http://localhost:3000
 * Jadwal   : tiap close candle harian UTC (00:00 UTC = 07:00 WIB) + delaySec (default 60 detik)
 * Alur scan: ambil semua ticker spot USDT -> urut top gainer 24 jam -> ambil N teratas -> cek candle 1D satu per satu
 *            (lihat daily_strategy.js) -> sinyal BUY dibuka paper di harga ask saat scan, maks maxOpenPositions posisi.
 * Posisi   : stop di bawah low candle sinyal, take profit di RR x R, stop naik mengikuti low candle harian baru (trailing).
 *            Stop/TP dicek tiap intervalSec memakai candle 1 menit yang sudah close.
 * Env      : PORT, DATA_DIR, DASHBOARD_TOKEN (wajib di server publik), CONFIG_JSON, dan env notifikasi (lihat notify.js)
 * Ambang volume: config.strategy.signal.volMult (volume sinyal harus > rata-rata N candle sebelumnya x volMult).
 */
const fs = require('fs'), path = require('path'), http = require('http');
const bg = require('./bitget');
const nt = require('./notify');
const { evaluate, mergeConfig, DEFAULT_CONFIG } = require('./daily_strategy');

const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DIR, { recursive: true });
const CFG_FILE = path.join(DIR, 'config.json'), ST_FILE = path.join(DIR, 'state.json');
const DAY = 864e5;
const sleep = bg.sleep;

const DEFAULTS = {
  universe: {
    mode: 'all',               // 'all' = semua pair USDT di Bitget spot | 'list' = hanya koin di data/universe.json (peringkat top gainer dihitung di antara mereka)
    file: 'universe.json',
    minVolume24hUsdt: 200000,  // pair dengan volume 24 jam di bawah ini diabaikan (hindari koin tidak likuid)
    excludeBases: [],          // koin yang selalu dilewati, mis. ["LUNC"]
  },
  topGainers: 20,              // jumlah top gainer 24 jam yang discan
  delaySec: 60,                // jeda setelah close candle harian
  positionSizeUsdt: 100,       // ukuran posisi virtual per trade (50 atau 100)
  feePct: 0.1,                 // fee per sisi (%)
  paperSlipPct: 0.3,           // slippage tambahan pada exit stop (%), supaya paper tidak terlalu optimis
  maxOpenPositions: 3,
  maxSignalAgeMin: 120,        // sinyal lebih tua dari ini (menit sejak close candle) tidak dibuka (mis. bot baru dinyalakan siang hari)
  maxEntryGapPct: 3,           // lewati sinyal kalau harga ask saat scan sudah > close candle sinyal x (1 + 3%)
  management: { enabled: true, intervalSec: 60 },
  notify: { onStart: true, scanSummary: true, onTrade: true, onError: true },
  timezone: 'Asia/Jakarta',    // hanya untuk tampilan dashboard
  strategy: {},                // override daily_strategy.js, mis. {"signal":{"volMult":2}}
};
const STABLES = new Set(['USDC', 'USDT', 'DAI', 'USDE', 'USDS', 'USD1', 'FDUSD', 'TUSD', 'PYUSD', 'USDD', 'BUSD', 'GUSD', 'USDP', 'LUSD', 'EURC', 'EURI', 'USDG', 'RLUSD']);

// Stablecoin (daftar eksplisit) dan aset RWA/emas yang bukan kripto biasa
const isStable = (base) => STABLES.has(base.toUpperCase());
const RWA_BASES = new Set(['XAUT', 'PAXG']);
const UNSUPPORTED_TTL = 7 * DAY; // pair tanpa candle 1Dutc dicek ulang tiap 7 hari

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const mergeDeep = (a, b) => {
  const o = { ...a };
  for (const k of Object.keys(b || {})) o[k] = b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k]) ? mergeDeep(a[k], b[k]) : b[k];
  return o;
};

// ───────── Konfigurasi: bawaan kode < data/config.json < variabel lingkungan CONFIG_JSON ─────────
// JSON rusak = bot TIDAK dijalankan (lebih aman daripada diam-diam memakai nilai bawaan).
function parseOrDie(text, label) {
  try { return JSON.parse(text); } catch (e) {
    console.error(`\nERROR: ${label} bukan JSON yang valid: ${e.message}\nPeriksa koma antar baris, tanda kutip, dan kurung. Bot tidak dijalankan.`);
    process.exit(1);
  }
}
function unknownKeys(user, ref, prefix = '') {
  const out = [];
  for (const k of Object.keys(user || {})) {
    if (!(k in ref)) out.push(prefix + k);
    else if (user[k] && typeof user[k] === 'object' && !Array.isArray(user[k]) && ref[k] && typeof ref[k] === 'object' && !Array.isArray(ref[k])) out.push(...unknownKeys(user[k], ref[k], `${prefix}${k}.`));
  }
  return out;
}
const configWarnings = [];
const fileExists = fs.existsSync(CFG_FILE);
const fileCfg = fileExists ? parseOrDie(fs.readFileSync(CFG_FILE, 'utf8'), CFG_FILE) : {};
const envCfg = process.env.CONFIG_JSON ? parseOrDie(process.env.CONFIG_JSON, 'Variabel lingkungan CONFIG_JSON') : {};
for (const [src, obj] of [['config.json', fileCfg], ['CONFIG_JSON', envCfg]]) {
  const bad = unknownKeys(obj, { ...DEFAULTS, strategy: DEFAULT_CONFIG });
  if (bad.length) configWarnings.push(`${src}: pengaturan tidak dikenal (kemungkinan salah ketik, diabaikan): ${bad.join(', ')}`);
}
const baseCfg = mergeDeep(DEFAULTS, fileCfg);
// config.json contoh ditulis lengkap (termasuk strategy.signal.volMult) supaya mudah diubah
if (!fileExists) fs.writeFileSync(CFG_FILE, JSON.stringify({ ...baseCfg, strategy: mergeConfig(baseCfg.strategy) }, null, 2));
const config = mergeDeep(baseCfg, envCfg);
const configSource = process.env.CONFIG_JSON ? 'config.json + variabel CONFIG_JSON (CONFIG_JSON menang)' : fileExists ? 'config.json' : 'bawaan kode (config.json baru dibuat)';
const strat = () => mergeConfig(config.strategy);

const state = { positions: [], trades: [], done: {}, unsupported: {}, tokenized: [], scan: null, scanInfo: null, lastScan: null, nextScan: null, log: [], ...readJson(ST_FILE, {}) };
const save = () => { fs.writeFileSync(ST_FILE + '.tmp', JSON.stringify(state, null, 2)); fs.renameSync(ST_FILE + '.tmp', ST_FILE); };
function log(m) {
  console.log(new Date().toISOString(), m);
  state.log.unshift({ t: Date.now(), m });
  state.log.length = Math.min(state.log.length, 100);
}
async function notify(kind, text) {
  if (config.notify[kind] === false) return;
  const r = await nt.send(text);
  if (!r.ok && !r.skipped) log('Notifikasi gagal: ' + r.error);
}
const f2 = (v, d = 4) => (Number.isFinite(v) ? +v.toFixed(d) : v);

// ───────── Posisi ─────────
function closePos(p, px0, time, reason) {
  const isTp = reason.startsWith('Take profit');
  const px = isTp ? px0 : px0 * (1 - config.paperSlipPct / 100); // TP = order limit; stop = market (kena slippage)
  const pnl = p.qty * px * (1 - config.feePct / 100) - p.sizeUsdt;
  state.positions = state.positions.filter((x) => x !== p);
  const t = { ...p, exitPrice: px, exitTime: time, reason, pnlUsdt: f2(pnl, 2), pnlPct: f2((pnl / p.sizeUsdt) * 100, 2), r: f2(pnl / p.riskUsdt, 2) };
  state.trades.unshift(t);
  state.trades.length = Math.min(state.trades.length, 2000);
  log(`SELL ${p.symbol} @ ${f2(px)} (${reason}) PnL ${t.pnlPct}% (${t.r}R)`);
  notify('onTrade', `🔴 SELL ${p.symbol}\nHarga ${f2(px)} | ${reason}\nPnL ${t.pnlPct}% (${t.pnlUsdt} USDT, ${t.r}R) | paper`);
}

// Coba buka posisi paper. Mengembalikan null kalau berhasil, atau teks alasan kalau ditolak.
function openPosition(row, e, tk) {
  const S = strat(), entry = tk.ask > 0 ? tk.ask : tk.last;
  if (!(entry > 0)) return 'Harga tidak tersedia';
  const gap = (entry / e.close - 1) * 100;
  if (gap > config.maxEntryGapPct) return `Harga sudah naik ${gap.toFixed(1)}% dari close (batas ${config.maxEntryGapPct}%)`;
  const risk = entry - e.stop;
  if (!(risk > 0)) return 'Harga sudah di bawah stop';
  const stopPct = (risk / entry) * 100;
  if (S.risk.maxStopPct > 0 && stopPct > S.risk.maxStopPct) return `Stop terlalu jauh (${stopPct.toFixed(1)}%)`;
  const size = config.positionSizeUsdt, now = Date.now();
  state.positions.push({
    symbol: row.symbol, entryPrice: entry, entryTime: now, signalTime: e.time, signalClose: e.close, gapPct: f2(gap, 2),
    stop0: e.stop, stop: e.stop, tp: entry + S.risk.rr * risk, rr: S.risk.rr, stopPct: f2(stopPct, 2), sizeUsdt: size,
    qty: (size * (1 - config.feePct / 100)) / entry, riskUsdt: (size * stopPct) / 100,
    peak: entry, trailed: false, trailDone: 0, slSince: now, checkedUntil: now, lastPrice: entry, lastCheck: now,
  });
  state.done[row.symbol] = e.time;
  const p = state.positions.at(-1);
  log(`BUY ${row.symbol} (#${row.rank}) @ ${f2(entry)} | SL ${f2(p.stop)} | TP ${f2(p.tp)} | stop ${p.stopPct}%`);
  notify('onTrade', `🟢 BUY ${row.symbol} (top gainer #${row.rank}, ${f2(row.chg24 * 100, 1)}% / 24j)\nEntry ${f2(entry)} (paper, ${size} USDT)\nStop loss ${f2(p.stop)} (-${p.stopPct}%)\nTake profit ${f2(p.tp)} (${p.rr}R)\nVolume ${f2(e.volRatio, 1)}x rata-rata`);
  return null;
}

// Stop / TP intrabar. Pakai candle 1 menit yang sudah close; kalau bot sempat mati lama, pakai candle 1 jam.
// Dalam satu candle yang menyentuh stop DAN TP, stop dianggap kena duluan (konservatif).
async function managePosition(p) {
  const gap = Date.now() - p.checkedUntil, bar = gap > 290 * 6e4 ? '1h' : '1m', ms = bg.MS[bar];
  const need = Math.min(bar === '1m' ? 300 : 200, Math.ceil(gap / ms) + 2);
  const cs = (await bg.candles(p.symbol, bar, need)).filter((c) => c.time >= p.checkedUntil);
  const sl = () => (p.trailed ? 'Trailing stop' : 'Stop loss'), tpL = `Take profit ${p.rr}R`;
  for (const c of cs) {
    const canStop = c.time >= p.slSince; // level stop baru hanya berlaku untuk candle sesudah stop dipasang
    if (canStop && c.open <= p.stop) return closePos(p, c.open, c.time + ms, sl());
    if (c.open >= p.tp) return closePos(p, c.open, c.time + ms, tpL);
    if (canStop && c.low <= p.stop) return closePos(p, p.stop, c.time + ms, sl());
    if (c.high >= p.tp) return closePos(p, p.tp, c.time + ms, tpL);
    p.peak = Math.max(p.peak, c.high); p.checkedUntil = c.time + ms; p.lastPrice = c.close;
  }
  p.lastCheck = Date.now();
}
let managing = false;
async function managePositions() {
  if (!config.management.enabled || managing || !state.positions.length) return;
  managing = true;
  try {
    for (const p of [...state.positions]) { try { await managePosition(p); } catch (e) { log(`Manajemen ${p.symbol}: ${e.message}`); } }
    save();
  } finally { managing = false; }
}

// Trailing: tiap candle harian baru close (setelah candle sinyal), stop naik ke (low terendah N candle terakhir) x (1 - buffer).
// Stop tidak pernah turun. Mengembalikan true kalau stop naik.
function applyTrailing(p, daily) {
  const R = strat().risk; let moved = false;
  if (!R.trailing) return false;
  for (let j = 0; j < daily.length; j++) {
    const c = daily[j];
    if (c.time <= p.signalTime || c.time <= p.trailDone) continue;
    if (p.peak >= p.entryPrice + (R.trailAfterR || 0) * (p.entryPrice - p.stop0)) {
      let lw = Infinity;
      for (let q = Math.max(0, j - (R.trailN || 1) + 1); q <= j; q++) lw = Math.min(lw, daily[q].low);
      const ns = lw * (1 - R.stopBufferPct / 100);
      if (ns > p.stop) { p.stop = ns; p.trailed = true; p.slSince = Date.now(); moved = true; }
    }
    p.trailDone = c.time;
  }
  return moved;
}

// ───────── Scan ─────────
function universeSet() {
  if (config.universe.mode !== 'list') return null;
  const f = path.join(DIR, config.universe.file), u = readJson(f, null);
  if (!u || !Array.isArray(u.pairs)) { log(`universe.mode=list tapi ${f} tidak ada/rusak, memakai semua pair`); return null; }
  return new Set(u.pairs.map((x) => x.pair.replace('-', '')));
}

let scanning = false;
async function scanAll() {
  if (scanning) return;
  scanning = true;
  const t0 = Date.now(), moves = [];
  try {
    // 1) kelola posisi lama dulu: kejar stop/TP yang terlewat, lalu naikkan trailing dengan candle harian yang baru close
    await managePositions();
    for (const p of [...state.positions]) {
      try {
        const old = p.stop;
        if (applyTrailing(p, await bg.candles(p.symbol, '1D', 30))) { moves.push(`${p.symbol}: stop ${f2(old)} -> ${f2(p.stop)}`); log(`Trailing ${p.symbol}: stop naik ke ${f2(p.stop)}`); }
      } catch (e) { log(`Trailing ${p.symbol}: ${e.message}`); }
    }

    // 2) top gainer 24 jam
    const S = strat(), U = config.universe, uni = universeSet();
    const excl = new Set([...STABLES, ...U.excludeBases.map((x) => x.toUpperCase())]);
    const all = await bg.tickers();

    // Aset tokenized (saham/ETF) di Bitget: baseCoin berawalan huruf kecil, mis. "rELVN". Daftar terakhir yang berhasil disimpan di state.
    try {
      const meta = await bg.symbols();
      if (meta.length) state.tokenized = meta.filter((m) => /^[a-z]/.test(m.base || '')).map((m) => m.symbol);
    } catch (e) { log('Metadata symbols gagal (pakai daftar tokenized tersimpan): ' + e.message); }
    const tokSet = new Set(state.tokenized || []);
    state.unsupported = state.unsupported || {};
    const isUnsupported = (sym) => state.unsupported[sym] && Date.now() - state.unsupported[sym] < UNSUPPORTED_TTL;

    // kandidat lebih banyak dari topGainers sebagai cadangan kalau ada pair yang dilewati
    const pool = all
      .filter((t) => {
        const base = t.symbol.slice(0, -4);
        return t.symbol.endsWith('USDT') && Number.isFinite(t.chg24) && t.volUsdt >= U.minVolume24hUsdt
          && !excl.has(base) && !isStable(base) && !RWA_BASES.has(base) && !tokSet.has(t.symbol)
          && (!uni || uni.has(t.symbol)) && !isUnsupported(t.symbol);
      })
      .sort((a, b) => b.chg24 - a.chg24).slice(0, config.topGainers + 15);

    // 3) screening satu per satu, berhenti setelah topGainers pair VALID dicek
    const rows = [], cands = [], errs = [];
    let valid = 0;
    for (const tk of pool) {
      if (valid >= config.topGainers) break;
      const row = { symbol: tk.symbol, rank: valid + 1, chg24: tk.chg24, price: tk.last, volUsdt: tk.volUsdt, signal: false, result: '-' };
      rows.push(row); valid++;
      try {
        const k = await bg.candles(tk.symbol, '1D', 30);
        if (k.length < Math.max(8, S.signal.volLookback + 2)) { row.result = 'Data kurang'; continue; }
        const last = k.at(-1), e = evaluate(k, k.length - 1, S);
        row.ageMin = Math.round((Date.now() - (last.time + DAY)) / 6e4);
        Object.assign(row, { green: e.green, bodyPct: e.bodyPct, wickPct: e.wickPct, bigBody: e.bigBody, engulf: e.engulf, wickOk: e.wickOk, breakout: e.breakout, volOk: e.volOk, volRatio: e.volRatio, signal: !!e.ok });
        if (!e.ok) continue;
        if (state.positions.some((p) => p.symbol === tk.symbol)) { row.result = 'Sudah punya posisi'; continue; }
        if (state.done[tk.symbol] === e.time) { row.result = 'Sinyal ini sudah diproses'; continue; }
        if (row.ageMin > config.maxSignalAgeMin) { row.result = `Sinyal lama (${row.ageMin} mnt)`; continue; }
        cands.push({ row, e, tk });
      } catch (ex) {
        if (ex.code === '48001' || /Parameter validation/i.test(ex.message)) { // tidak punya candle 1Dutc: catat, jangan hitung sebagai error maupun slot
          state.unsupported[tk.symbol] = Date.now();
          rows.pop(); valid--;
          log(`Dilewati (tanpa candle 1Dutc): ${tk.symbol}`);
          continue;
        }
        errs.push(`${tk.symbol}: ${ex.message}`); row.result = 'Error: ' + ex.message;
      }
      await sleep(120); // jaga rate limit Bitget
    }
    const top = rows;

    // 4) isi slot kosong, prioritas = peringkat top gainer
    cands.sort((a, b) => a.row.rank - b.row.rank);
    let slots = Math.max(0, config.maxOpenPositions - state.positions.length), opened = 0;
    for (const c of cands) {
      if (slots <= 0) { c.row.result = 'Tidak kebagian slot'; continue; }
      const why = openPosition(c.row, c.e, c.tk);
      if (why) c.row.result = why; else { c.row.result = 'Dibuka'; slots--; opened++; }
    }

    const sec = Math.round((Date.now() - t0) / 1000);
    state.scan = { time: Date.now(), candleTime: Math.floor(Date.now() / DAY) * DAY - DAY, rows, universeSize: all.length };
    state.scanInfo = { checked: top.length, signals: rows.filter((r) => r.signal).length, opened, errors: errs.length, seconds: sec };
    state.lastScan = Date.now();
    log(`Scan selesai: ${top.length} top gainer, sinyal ${state.scanInfo.signals}, dibuka ${opened}, error ${errs.length} (${sec} dtk)`);
    if (errs.length) log('Contoh error: ' + errs.slice(0, 3).join(' | '));
    save();
    if (config.notify.onError && errs.length >= Math.max(3, top.length * 0.3)) await notify('onError', `⚠️ Scan: ${errs.length} dari ${top.length} pair error\n${errs.slice(0, 3).join(' | ')}`);
    const sig = rows.filter((r) => r.signal);
    const lines = [
      `📊 Scan daily selesai (${top.length} top gainer dicek)`,
      `Sinyal BUY: ${sig.length}` + (sig.length ? ` -> ${sig.map((r) => `${r.symbol} [${r.result}]`).join(', ')}` : ''),
      ...(moves.length ? ['Stop naik: ' + moves.join('; ')] : []),
      `Posisi terbuka: ${state.positions.length}/${config.maxOpenPositions}${state.positions.length ? ' (' + state.positions.map((p) => p.symbol).join(', ') + ')' : ''}`,
    ];
    await notify('scanSummary', lines.join('\n'));
  } catch (e) {
    log('Scan gagal: ' + e.message);
    await notify('onError', `❌ Scan gagal: ${e.message}`);
  } finally { scanning = false; }
}

// jadwal: boundary harian UTC (00:00 UTC = 07:00 WIB) + delaySec
function scheduleNext() {
  const now = Date.now();
  let t = Math.floor(now / DAY) * DAY + config.delaySec * 1000;
  if (t <= now) t += DAY;
  state.nextScan = t;
  setTimeout(async () => { await scanAll(); scheduleNext(); }, t - now);
}

function startServer() {
  const ok = (req) => !process.env.DASHBOARD_TOKEN || req.headers['x-token'] === process.env.DASHBOARD_TOKEN;
  const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
  http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/') return send(res, 200, fs.readFileSync(path.join(__dirname, 'daily_dashboard.html'), 'utf8'), 'text/html; charset=utf-8');
    if (u.startsWith('/api/')) {
      if (!ok(req)) return send(res, 401, 'unauthorized', 'text/plain');
      if (u === '/api/state') {
        return send(res, 200, {
          config: { ...config, strategy: strat() }, configInfo: { source: configSource, warnings: configWarnings }, notifyProvider: nt.provider(),
          positions: state.positions, trades: state.trades.slice(0, 500), scan: state.scan, scanInfo: state.scanInfo,
          lastScan: state.lastScan, nextScan: state.nextScan, log: state.log.slice(0, 30), now: Date.now(),
        });
      }
      if (u === '/api/scan' && req.method === 'POST') { scanAll(); return send(res, 200, { ok: true }); }
    }
    send(res, 404, 'not found', 'text/plain');
  }).listen(process.env.PORT || 3000, () => log(`Dashboard di port ${process.env.PORT || 3000}`));
}

if (require.main === module) {
  for (const w of configWarnings) { console.warn('PERINGATAN konfigurasi: ' + w); log('PERINGATAN konfigurasi: ' + w); }
  if (!process.env.DASHBOARD_TOKEN) console.warn('PERINGATAN: DASHBOARD_TOKEN belum diset, dashboard terbuka untuk siapa saja yang tahu URL-nya.');
  startServer();
  const S = strat();
  notify('onStart', `🤖 Bot daily aktif (PAPER, Bitget spot)\nTop ${config.topGainers} gainer | maks ${config.maxOpenPositions} posisi x ${config.positionSizeUsdt} USDT\nVolume > ${S.signal.volMult}x rata-rata ${S.signal.volLookback} candle | RR ${S.risk.rr} | trailing ${S.risk.trailing ? 'on' : 'off'}`);
  scanAll().then(scheduleNext);
  if (config.management.enabled) setInterval(managePositions, Math.max(10, config.management.intervalSec) * 1000);
}
module.exports = { scanAll, managePositions, managePosition, applyTrailing, openPosition, closePos, state, config };
