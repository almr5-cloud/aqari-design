/* ============================================================================
   اختبار ذاتي للـWorker بعد النشر.

   يقرأ المفتاحين من ~/aqari-keys.txt ويطبع **الردود فقط** لا المفاتيح.

   التشغيل من مجلد worker:  node selftest.mjs
   ========================================================================= */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const txt = readFileSync(join(homedir(), 'aqari-keys.txt'), 'utf8');
const get = n => (txt.match(new RegExp('^' + n + '=(.+)$', 'm')) || [])[1];

const WEBHOOK_KEY = get('WEBHOOK_KEY');
const STATS_KEY = get('STATS_KEY');
if (!WEBHOOK_KEY || !STATS_KEY) {
  console.error('❌ لم أجد المفتاحين في aqari-keys.txt');
  process.exit(1);
}

const BASE = 'https://aqari-bridge.noor-almr.workers.dev';
let fails = 0;

async function check(label, expect, run) {
  process.stdout.write('• ' + label + ' … ');
  try {
    const got = await run();
    const ok = expect(got);
    console.log(ok ? '✅' : '❌  الردّ: ' + JSON.stringify(got).slice(0, 300));
    if (!ok) fails++;
  } catch (e) {
    console.log('❌  ' + e.message);
    fails++;
  }
}

const txtOf = r => r.text();

await check('مفتاح ويبهوك خاطئ يُرفض', g => g.s === 401 && g.b === 'unauthorized',
  async () => { const r = await fetch(BASE + '/whop?key=wrong'); return { s: r.status, b: (await txtOf(r)).trim() }; });

await check('مفتاح إحصاءات خاطئ يُرفض', g => g.s === 401,
  async () => { const r = await fetch(BASE + '/stats?key=wrong'); return { s: r.status, b: (await txtOf(r)).trim() }; });

await check('المفتاح الصحيح يصل إلى Firebase', g => /user_not_found/.test(g.b),
  async () => {
    const r = await fetch(BASE + '/whop?key=' + encodeURIComponent(WEBHOOK_KEY), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'payment_succeeded', data: { user: { email: 'test@example.com' } } })
    });
    return { s: r.status, b: (await txtOf(r)).trim() };
  });

await check('الإحصاءات تُقرأ', g => g.s === 200 && typeof g.j === 'object',
  async () => {
    const r = await fetch(BASE + '/stats?key=' + encodeURIComponent(STATS_KEY));
    const t = await txtOf(r);
    let j = null; try { j = JSON.parse(t); } catch {}
    return { s: r.status, j, b: t.slice(0, 200) };
  });

console.log(fails ? '\n❌ ' + fails + ' فشل' : '\n✅ كل الاختبارات نجحت');
process.exit(fails ? 1 : 0);
