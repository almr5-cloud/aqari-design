/* ============================================================================
   يضع عنوان ويبهوك Whop كاملاً في حافظة ويندوز.

   السبب: العنوان يحوي WEBHOOK_KEY. وضعُه في الحافظة يعني أنه ينتقل من الملف
   إلى حقل Whop مباشرة بلا أن يظهر في الشاشة ولا في أي محادثة.

   التشغيل من مجلد worker:  node whop-url.mjs
   ========================================================================= */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const WORKER = 'https://aqari-bridge.noor-almr.workers.dev';

const keyFile = join(homedir(), 'aqari-keys.txt');
let key;
try {
  key = (readFileSync(keyFile, 'utf8').match(/^WEBHOOK_KEY=(.+)$/m) || [])[1];
} catch {
  console.error('\n❌ لم أجد ' + keyFile + '\n');
  process.exit(1);
}
if (!key) {
  console.error('\n❌ لا يوجد سطر WEBHOOK_KEY في ' + keyFile + '\n');
  process.exit(1);
}

const url = WORKER + '/whop?key=' + key.trim();
const r = spawnSync('clip', { input: url, shell: true });
if (r.status !== 0) {
  console.error('\n❌ تعذّر النسخ إلى الحافظة.\n' +
                '   افتح ' + keyFile + ' وركّب العنوان يدوياً:\n' +
                '   ' + WORKER + '/whop?key=<WEBHOOK_KEY>\n');
  process.exit(1);
}

console.log('\n✅ العنوان في الحافظة (' + url.length + ' حرفاً) — لم يُطبع هنا عمداً.');
console.log('\n   في Whop: احذف ما في حقل Endpoint URL، ثم Ctrl+V، ثم Save.');
console.log('\n   تحقّق بعدها أنه يبدأ بـ ' + WORKER + '/whop?key=\n');
