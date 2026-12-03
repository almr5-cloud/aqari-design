/* ============================================================================
   إعداد Cloudflare Worker بأمر واحد.

   يولّد المفتاحين، ويقرأ مفتاح حساب خدمة Firebase، ويضبط الأسرار الخمسة،
   وينشر الـWorker، ويطبع عنوانه.

   🔒 مبدأ هذا السكربت: الأسرار لا تُطبع في الطرفية أبداً.
   تُمرَّر إلى wrangler عبر stdin وتُحفظ في ملف خارج المستودع. السبب أن
   مخرجات الطرفية تُقرأ ويُحتفظ بها، ومفتاح حساب الخدمة يتجاوز كل قواعد
   الحماية — من يملكه يملك قاعدة البيانات كاملة.

   التشغيل من مجلد worker:
     node setup.mjs "C:\\Users\\Admin\\Downloads\\aqari-design-xxxx.json"
   ========================================================================= */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function die(msg) {
  console.error('\n❌ ' + msg + '\n');
  process.exit(1);
}

/* ─── 1) العثور على ملف حساب الخدمة ─── */
let saPath = process.argv[2];

if (!saPath) {
  const dl = join(homedir(), 'Downloads');
  const hit = existsSync(dl)
    ? readdirSync(dl).filter(f => /firebase-adminsdk.*\.json$/i.test(f)
                              || /^aqari-design-.*\.json$/i.test(f))
    : [];
  if (hit.length === 1) {
    saPath = join(dl, hit[0]);
    console.log('• وجدت مفتاح حساب الخدمة في مجلد التنزيلات');
  } else if (hit.length > 1) {
    die('وجدت أكثر من ملف محتمل في التنزيلات — مرّر المسار الصحيح:\n   ' +
        hit.map(h => join(dl, h)).join('\n   '));
  } else {
    die('لم أجد ملف حساب الخدمة.\n' +
        '   نزّله من: Firebase Console ← ⚙️ Project settings ← Service accounts\n' +
        '   ← Generate new private key\n' +
        '   ثم شغّل:  node setup.mjs "مسار-الملف.json"');
  }
}

if (!existsSync(saPath)) die('المسار غير موجود: ' + saPath);

let sa;
try {
  sa = JSON.parse(readFileSync(saPath, 'utf8'));
} catch {
  die('الملف ليس JSON صالحاً: ' + saPath);
}

for (const k of ['project_id', 'client_email', 'private_key']) {
  if (!sa[k]) die('الملف ينقصه الحقل "' + k + '" — هل هو ملف حساب خدمة فعلاً؟');
}
if (sa.project_id !== 'aqari-design') {
  console.log('⚠️  تنبيه: معرّف المشروع في الملف هو "' + sa.project_id +
              '" وليس "aqari-design". تابع فقط إن كنت متأكداً.');
}

/* ─── 2) توليد المفتاحين وحفظهما خارج المستودع ─── */
const WEBHOOK_KEY = randomBytes(24).toString('hex');
const STATS_KEY   = randomBytes(24).toString('hex');

const keyFile = join(homedir(), 'aqari-keys.txt');
writeFileSync(keyFile,
  'مفاتيح عقاري ديزاين — ' + new Date().toISOString().slice(0, 10) + '\n' +
  'احفظ هذا الملف. Cloudflare لا يعرض قيم الأسرار بعد حفظها.\n' +
  'ولا تضعه داخل مجلد المشروع — المستودع عام.\n\n' +
  'WEBHOOK_KEY=' + WEBHOOK_KEY + '\n' +
  'STATS_KEY=' + STATS_KEY + '\n', 'utf8');

console.log('• وُلِّد المفتاحان وحُفظا في: ' + keyFile);
console.log('  (لم يُطبعا هنا عمداً — مخرجات الطرفية تُقرأ ويُحتفظ بها)');

/* ─── 3) ضبط الأسرار ─── */
function putSecret(name, value) {
  process.stdout.write('• ' + name + ' … ');
  const r = spawnSync(NPX, ['wrangler', 'secret', 'put', name], {
    input: value,
    encoding: 'utf8',
    shell: process.platform === 'win32'
  });
  const out = (r.stdout || '') + (r.stderr || '');
  if (r.status !== 0) {
    console.log('فشل');
    /* المخرجات قد تحوي السر في حالات نادرة — نطبع السطر الأول فقط */
    die(name + ': ' + out.split('\n').find(l => /error|ERROR/i.test(l)) ||
        'فشل بلا رسالة واضحة');
  }
  console.log('✅');
}

console.log('\nضبط الأسرار في Cloudflare:');
putSecret('WEBHOOK_KEY', WEBHOOK_KEY);
putSecret('STATS_KEY', STATS_KEY);
putSecret('FIREBASE_PROJECT_ID', sa.project_id);
putSecret('FIREBASE_CLIENT_EMAIL', sa.client_email);
putSecret('FIREBASE_PRIVATE_KEY', sa.private_key);

/* ─── 4) النشر ─── */
console.log('\nالنشر:');
const dep = spawnSync(NPX, ['wrangler', 'deploy'], {
  encoding: 'utf8',
  shell: process.platform === 'win32'
});
const depOut = (dep.stdout || '') + (dep.stderr || '');
if (dep.status !== 0) {
  console.error(depOut.slice(-1500));
  die('فشل النشر — الرسالة أعلاه');
}

const url = (depOut.match(/https:\/\/[A-Za-z0-9._-]+\.workers\.dev/) || [])[0];

console.log('\n' + '='.repeat(58));
if (url) {
  console.log('✅ نُشر الـWorker:');
  console.log('   ' + url);
  console.log('\nالصق هذا العنوان في المحادثة لإكمال الهجرة.');
} else {
  console.log('✅ نُشر — لكن لم أستطع استخراج العنوان. ابحث عنه في المخرجات أعلاه.');
  console.log(depOut.slice(-600));
}
console.log('='.repeat(58));
console.log('\n⚠️  مفاتيحك في: ' + keyFile + '  — احفظها، لا تُعرض ثانية.');
console.log('⚠️  وملف حساب الخدمة: احذفه من التنزيلات بعد التأكد من عمل كل شيء.');
