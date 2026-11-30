const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'dbot-'));
const bg=require('./bitget'), nt=require('./notify');
const sent=[]; nt.send=async(t)=>{sent.push(t);return{ok:true}};
const bot=require('./daily_bot'); const {state,config}=bot;
const DAY=864e5, now=Date.now(), lastT=Math.floor(now/DAY)*DAY-DAY;
const flat=(endT,n)=>Array.from({length:n},(_,i)=>({time:endT-(n-1-i)*DAY,open:100,high:102,low:98,close:100,volume:1000}));
const sigSeries=(endT)=>{const a=flat(endT-DAY,10);a.push({time:endT,open:100,high:111,low:99.5,close:110,volume:2000});return a;};
const tk=(symbol,chg,ask,vol=1e6)=>({symbol,last:ask,ask,bid:ask,chg24:chg,volUsdt:vol});
const series={AAAUSDT:sigSeries(lastT),BBBUSDT:sigSeries(lastT),CCCUSDT:sigSeries(lastT-3*DAY),DDDUSDT:sigSeries(lastT),EEEUSDT:flat(lastT,12),FFFUSDT:sigSeries(lastT)};
let minute={}; // symbol -> candles 1m scripted
bg.tickers=async()=>[tk('AAAUSDT',0.30,110.5),tk('BBBUSDT',0.25,110.2),tk('CCCUSDT',0.2,110),tk('DDDUSDT',0.35,120),tk('EEEUSDT',0.1,100),
  tk('USDCUSDT',0.5,1),tk('LOWVOLUSDT',0.9,5,1000),tk('FFFUSDT',-0.01,110),tk('BTCEUR',0.8,1),
  tk('RTOKUSDT',0.9,100),tk('BADUSDT',0.4,50),tk('XAUTUSDT',0.6,100)];
bg.symbols=async()=>[{symbol:'AAAUSDT',base:'AAA'},{symbol:'RTOKUSDT',base:'rTOK'},{symbol:'BADUSDT',base:'BAD'}];
bg.candles=async(s,bar,n)=>{if(s==='BADUSDT'){const e=new Error('Parameter validation failed null');e.code='48001';throw e;}return bar==='1D'?(series[s]||[]):(minute[s]||[]);};
config.maxSignalAgeMin=2000; config.maxOpenPositions=1;

(async()=>{
 await bot.scanAll();
 const rows=Object.fromEntries(state.scan.rows.map(r=>[r.symbol,r]));
 assert(!rows.USDCUSDT&&!rows.LOWVOLUSDT&&!rows.BTCEUR,'filter stablecoin/volume/non-USDT');
 assert(!rows.RTOKUSDT,'tokenized dikeluarkan'); assert(!rows.XAUTUSDT,'RWA dikeluarkan');
 assert(!rows.BADUSDT&&state.unsupported.BADUSDT,'48001 dilewati dan dicache'); assert.equal(state.scanInfo.errors,0,'48001 bukan error');
 assert.equal(rows.DDDUSDT.rank,1,'rank tidak terganggu pair yang dilewati');
 assert.equal(rows.AAAUSDT.result,'Dibuka'); assert.equal(rows.BBBUSDT.result,'Tidak kebagian slot');
 assert(/Sinyal lama/.test(rows.CCCUSDT.result)); assert(/naik/.test(rows.DDDUSDT.result)); assert(!rows.EEEUSDT.signal);
 assert.equal(state.positions.length,1); const p=state.positions[0];
 assert.equal(p.symbol,'AAAUSDT'); assert(Math.abs(p.stop0-99.5*0.999)<1e-9); assert(Math.abs(p.tp-(110.5+2*(110.5-p.stop0)))<1e-9);
 assert(sent.some(m=>m.includes('BUY AAAUSDT'))&&sent.some(m=>m.includes('Scan daily selesai')));
 // scan ulang: tidak membuka ganda
 await bot.scanAll(); assert.equal(state.positions.length,1); 
 // trailing: candle harian baru dengan low 108 -> stop naik
 const d2=[...series.AAAUSDT,{time:lastT+DAY,open:110,high:116,low:108,close:114,volume:1500}];
 p.peak=116; assert(bot.applyTrailing(p,d2)); assert(Math.abs(p.stop-108*0.999)<1e-9&&p.trailed);
 assert(!bot.applyTrailing(p,d2),'tidak dobel'); 
 // TP: candle 1m menembus tp
 p.slSince=0; minute.AAAUSDT=[{time:p.checkedUntil,open:114,high:p.tp+1,low:113,close:p.tp,volume:1}];
 await bot.managePosition(p); assert.equal(state.positions.length,0);
 const t=state.trades[0]; assert(t.reason.startsWith('Take profit')); assert(t.r>1.9&&t.r<2.1,'R~2 got '+t.r);
 // stop: posisi baru, candle 1m low < stop -> keluar di stop dengan slippage
 config.maxOpenPositions=3; state.done={}; await bot.scanAll();
 const q=state.positions.find(x=>x.symbol==='AAAUSDT'); assert(q);
 minute.AAAUSDT=[{time:q.checkedUntil,open:110,high:111,low:q.stop-1,close:100,volume:1}];
 await bot.managePosition(q); const t2=state.trades[0]; assert.equal(t2.reason,'Stop loss');
 assert(Math.abs(t2.exitPrice-q.stop*(1-config.paperSlipPct/100))<1e-9); assert(t2.r<-1);
 fs.accessSync(path.join(process.env.DATA_DIR,'config.json'));
 const cj=JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR,'config.json'),'utf8')); assert.equal(cj.strategy.signal.volMult,1);
 console.log('semua tes bot lulus');
})().catch(e=>{console.error('GAGAL',e);process.exit(1)});
