'use strict';
/**
 * Notifikasi. Penyedia dipilih lewat env NOTIFY_PROVIDER = fonnte | cloudapi | telegram | none.
 * Kalau tidak diset, dipilih otomatis dari env yang tersedia (FONNTE_TOKEN, WA_CLOUD_TOKEN, TELEGRAM_BOT_TOKEN), selain itu none.
 *
 *  fonnte   : FONNTE_TOKEN, WA_TARGET (nomor tujuan, mis. 08123456789 atau 628123456789)
 *  cloudapi : WA_CLOUD_TOKEN, WA_PHONE_NUMBER_ID, WA_TARGET (format internasional tanpa +, mis. 628123456789)
 *             Catatan: pesan teks bebas lewat Cloud API hanya terkirim kalau kamu sudah chat ke nomor bisnis dalam 24 jam terakhir
 *             (atau pakai template pesan yang disetujui Meta).
 *  telegram : TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
 * send() tidak pernah melempar error; hasilnya { ok, skipped?, error? }.
 */
const E = process.env;
function provider() {
  const p = (E.NOTIFY_PROVIDER || '').toLowerCase();
  if (p) return p;
  if (E.FONNTE_TOKEN && E.WA_TARGET) return 'fonnte';
  if (E.WA_CLOUD_TOKEN && E.WA_PHONE_NUMBER_ID && E.WA_TARGET) return 'cloudapi';
  if (E.TELEGRAM_BOT_TOKEN && E.TELEGRAM_CHAT_ID) return 'telegram';
  return 'none';
}

const post = async (url, opt) => {
  const r = await fetch(url, { method: 'POST', ...opt });
  const body = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${body.slice(0, 200)}`);
  return body;
};

async function send(text) {
  const p = provider();
  try {
    if (p === 'none') return { ok: false, skipped: true };
    if (p === 'fonnte') {
      if (!E.FONNTE_TOKEN || !E.WA_TARGET) throw new Error('FONNTE_TOKEN / WA_TARGET belum diset');
      const body = await post('https://api.fonnte.com/send', {
        headers: { Authorization: E.FONNTE_TOKEN, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ target: E.WA_TARGET, message: text, countryCode: '62' }).toString(),
      });
      try { const j = JSON.parse(body); if (j.status === false) throw new Error(j.reason || 'Fonnte menolak pesan'); } catch (e) { if (e.message !== 'Unexpected end of JSON input' && !(e instanceof SyntaxError)) throw e; }
      return { ok: true };
    }
    if (p === 'cloudapi') {
      if (!E.WA_CLOUD_TOKEN || !E.WA_PHONE_NUMBER_ID || !E.WA_TARGET) throw new Error('WA_CLOUD_TOKEN / WA_PHONE_NUMBER_ID / WA_TARGET belum diset');
      await post(`https://graph.facebook.com/v21.0/${E.WA_PHONE_NUMBER_ID}/messages`, {
        headers: { Authorization: `Bearer ${E.WA_CLOUD_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: E.WA_TARGET, type: 'text', text: { body: text } }),
      });
      return { ok: true };
    }
    if (p === 'telegram') {
      if (!E.TELEGRAM_BOT_TOKEN || !E.TELEGRAM_CHAT_ID) throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID belum diset');
      await post(`https://api.telegram.org/bot${E.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: E.TELEGRAM_CHAT_ID, text }),
      });
      return { ok: true };
    }
    throw new Error(`NOTIFY_PROVIDER tidak dikenal: ${p}`);
  } catch (e) { return { ok: false, error: e.message }; }
}

module.exports = { send, provider };
