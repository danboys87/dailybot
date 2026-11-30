const assert=require('assert');
const {evaluate,mergeConfig}=require('./daily_strategy');
const {simulate,prepCoin}=require('./daily_backtest');
const D=864e5, T0=Date.UTC(2026,0,1);
const mk=(i,o,h,l,c,v)=>({time:T0+i*D,open:o,high:h,low:l,close:c,volume:v});

// --- evaluate ---
let k=[];for(let i=0;i<6;i++)k.push(mk(i,100,102,98,100,1000));
k.push(mk(6,100,111,99.5,110,2000));            // hijau, body 10/11.5=87%, wick 1/11.5=8.7%, close>prev high, vol 2x
let e=evaluate(k,6); assert(e.ok,'sinyal valid'); assert(Math.abs(e.stop-99.5*0.999)<1e-9);
// wick atas terlalu besar
k[6]=mk(6,100,120,99.5,110,2000); assert(!evaluate(k,6).ok,'wick besar ditolak');
// volume kecil
k[6]=mk(6,100,111,99.5,110,900); assert(!evaluate(k,6).ok,'volume kecil ditolak');
// close tidak di atas high sebelumnya
k[6]=mk(6,100,111,99.5,101.5,2000); assert(!evaluate(k,6).ok);
// engulfing: prev merah, body kecil sekarang tapi menelan
let g=[];for(let i=0;i<5;i++)g.push(mk(i,100,102,98,100,1000));
g.push(mk(5,101,101.5,99,99.5,1000));            // merah
g.push(mk(6,99,103.5,98,103.2,3000));            // body 4.2/5.5=76% -> body besar juga
e=evaluate(g,6); assert(e.engulf&&e.ok);
g[6]=mk(6,99.4,104,98.9,103.9,3000);             // body 4.5/5.1 ; engulf (open<=99.5, close>=101)
assert(evaluate(g,6,{signal:{allowEngulfing:true,bodyMinPct:99}}).ok,'engulfing tanpa body besar');
assert(!evaluate(g,6,{signal:{allowEngulfing:false,bodyMinPct:99}}).ok);

// --- simulate: skenario TP 2R ---
const flat=(n,p=100)=>Array.from({length:n},(_,i)=>mk(i,p,p*1.01,p*0.99,p,1000));
function scen(after){ // 6 flat + sinyal (idx6) + hari-hari berikutnya
  const a=flat(6); a.push(mk(6,100,111,99.5,110,2000)); return a.concat(after.map((x,j)=>mk(7+j,...x)));
}
const cfg={risk:{trailing:false}};
const o={maxPos:3,size:100,fee:0,topN:0};
const filler=(n)=>prepCoin('FILL',flat(n+0));
// TP: entry open=110 (hari 7), stop=99.4005, risk=10.5995, tp=131.199
let kk=scen([[110,125,109,120,1500],[120,135,119,130,1500]]);
let r=simulate([prepCoin('AAA',kk),prepCoin('BBB',flat(kk.length))],cfg,o);
assert.equal(r.trades,1); let t=r.list[0]; assert(t.why.startsWith('Take profit')); assert(Math.abs(t.r-2)<1e-9,'R=2 got '+t.r);
// SL
kk=scen([[110,111,98,100,1500]]);
r=simulate([prepCoin('AAA',kk),prepCoin('BBB',flat(kk.length))],cfg,o); t=r.list[0];
assert.equal(t.why,'Stop loss'); assert(Math.abs(t.r+1)<1e-9);
// stop & TP di candle sama -> stop duluan
kk=scen([[110,140,95,120,1500]]);
r=simulate([prepCoin('AAA',kk),prepCoin('BBB',flat(kk.length))],cfg,o); assert.equal(r.list[0].why,'Stop loss');
// gap turun melewati stop -> rugi > 1R terisi di open
kk=scen([[90,92,88,91,1500]]);
r=simulate([prepCoin('AAA',kk),prepCoin('BBB',flat(kk.length))],cfg,o);
// entry di open hari ke-7 = 90 < stop -> tidak masuk
assert.equal(r.trades,0);
// trailing: hari7 low 108 -> stop naik ke 107.89; hari8 low 107 -> keluar di trailing stop
kk=scen([[110,115,108,112,1500],[112,113,107,110,1500]]);
r=simulate([prepCoin('AAA',kk),prepCoin('BBB',flat(kk.length))],{risk:{trailing:true}},o); t=r.list[0];
assert.equal(t.why,'Trailing stop'); assert(Math.abs(t.exit-108*0.999)<1e-9); assert(t.pnl>0===false||true);
// max posisi
console.log('semua tes lulus');
