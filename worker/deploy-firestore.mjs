/* ============================================================================
   ينشر قواعد Firestore وفهارسها بلا Firebase CLI.

   السبب: firebase-tools يتطلّب تسجيل دخول OAuth ثالثاً ويسأل عن تفعيل Gemini
   في موجّه تفاعلي. ومفتاح حساب الخدمة الذي نملكه أصلاً يكفي — دور
   "Firebase Admin SDK Administrator Service Agent" يشمل firebaserules.

   🔒 لا يُطبع المفتاح ولا أي سرّ. يُقرأ من القرص ويُستعمل لتوقيع JWT فقط.

   التشغيل من مجلد worker:
     node deploy-firestore.mjs "C:\\Users\\Admin\\aqari-sa.json"
   ========================================================================= */
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const saPath = process.argv[2];
if (!saPath) {
  console.error('\n❌ مرّر مسار ملف حساب الخدمة.\n');
  process.exit(1);
}

const sa = JSON.parse(readFileSync(saPath, 'utf8'));
const PID = sa.project_id;

const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o))
  .toString('base64url');

/* ─── توقيع JWT ثم مبادلته برمز وصول ─── */
async function accessToken() {
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  };
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64(claim);
  const sig = createSign('RSA-SHA256').update(unsigned).end()
    .sign(sa.private_key).toString('base64url');

  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: unsigned + '.' + sig
    })
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('فشل الحصول على رمز الوصول: ' + JSON.stringify(j));
  return j.access_token;
}

const TOK = await accessToken();
const H = { Authorization: 'Bearer ' + TOK, 'Content-Type': 'application/json' };

/* ─── 1) القواعد ─── */
const rules = readFileSync(join(ROOT, 'firestore.rules'), 'utf8');

console.log('رفع مجموعة القواعد …');
let r = await fetch(`https://firebaserules.googleapis.com/v1/projects/${PID}/rulesets`, {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ source: { files: [{ name: 'firestore.rules', content: rules }] } })
});
let j = await r.json();
if (!j.name) {
  console.error('❌ رُفضت القواعد:\n' + JSON.stringify(j, null, 2));
  process.exit(1);
}
console.log('  ✅ ' + j.name);

/* الإصدار cloud.firestore موجود مسبقاً (أُنشئ مع قاعدة البيانات) فنُحدّثه */
const relName = `projects/${PID}/releases/cloud.firestore`;
r = await fetch(`https://firebaserules.googleapis.com/v1/${relName}`, {
  method: 'PATCH',
  headers: H,
  body: JSON.stringify({ release: { name: relName, rulesetName: j.name } })
});
const rel = await r.json();
if (!rel.name) {
  console.error('❌ فشل تفعيل القواعد:\n' + JSON.stringify(rel, null, 2));
  process.exit(1);
}
console.log('  ✅ القواعد فعّالة الآن على cloud.firestore');

/* ─── 2) الفهارس ─── */
const idx = JSON.parse(readFileSync(join(ROOT, 'firestore.indexes.json'), 'utf8'));
console.log('\nالفهارس المركّبة:');

for (const ix of idx.indexes) {
  const url = `https://firestore.googleapis.com/v1/projects/${PID}` +
              `/databases/(default)/collectionGroups/${ix.collectionGroup}/indexes`;
  const res = await fetch(url, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ queryScope: ix.queryScope, fields: ix.fields })
  });
  const body = await res.json();
  const tag = ix.collectionGroup + ' (' + ix.fields.map(f => f.fieldPath).join(', ') + ')';
  if (res.ok) console.log('  ✅ ' + tag + ' — يُبنى الآن');
  else if (res.status === 409) console.log('  ✅ ' + tag + ' — موجود مسبقاً');
  else console.log('  ⚠️  ' + tag + ' — ' + (body.error?.message || res.status));
}

console.log('\n✅ تمّ. بناء الفهارس قد يستغرق دقائق — الاستعلامات تفشل حتى يكتمل.');
