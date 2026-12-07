#!/usr/bin/env node
/* فحص ما قبل النشر — يُشغَّل قبل كل git push:
 *
 *     node tools/prepublish-check.mjs
 *
 * الغرض ليس التحقق من أن الكود "يبدو سليماً"، بل إغلاق أنواع الأعطال التي
 * أفلتت فعلاً في هذا المشروع من قبل (HANDOFF.md §9):
 *   · أعطال صامتة لا تظهر إلا عند العميل
 *   · نص نائب يُنشر على صفحة إنتاج
 *   · سر يدخل مستودعاً عاماً
 *   · ضمان مبيعات يتوقف عن كونه صحيحاً بلا أن ينتبه أحد
 *
 * الخروج بـ0 = صالح للنشر · بـ1 = لا تنشر.
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const notes = [];
const fail = (file, msg) => problems.push({ file, msg });

/* الصفحات التي تُنشر فعلاً على الموقع. أي ملف خارجها لا يُفحص. */
const PUBLISHED = [
  'index.html', 'app.html', 'about.html', '404.html',
  'terms.html', 'privacy.html', 'refund.html', 'contact.html',
  'en/index.html', 'en/app.html', 'en/about.html',
  'stats.html',
];

/* مسودّات جاهزة لكنها محجوبة عن النشر حتى موافقة المالك (M10 · M19).
   تعيش في docs/drafts/ خارج Git، فلا تصل إلى المستودع العام ولا إلى الموقع.
   لإعادتها: انسخها إلى en/ ثم أعِد أسماءها إلى PUBLISHED أعلاه. */
const HELD_BACK = ['docs/drafts/brokerage.html', 'docs/drafts/legal.html'];

const read = (f) => readFileSync(join(ROOT, f), 'utf8');
const pages = PUBLISHED.filter((f) => existsSync(join(ROOT, f)));
const missing = PUBLISHED.filter((f) => !existsSync(join(ROOT, f)));
missing.forEach((f) => notes.push(`صفحة مُعلَنة غير موجودة (تُتجاهَل): ${f}`));
HELD_BACK.filter((f) => existsSync(join(ROOT, f)))
  .forEach((f) => notes.push(`محجوبة عن النشر بانتظار موافقة المالك: ${f}`));

/* ── 1. لا نص نائب على صفحة إنتاج ─────────────────────────────────────
   مثال حيّ: مسودّة السياسات فيها {{OWNER_POSTAL_ADDRESS}} عمداً حتى يملأه
   المالك (البند M10)، ووجوده يمنع نشرها — وهذا هو المقصود. */
for (const f of pages) {
  const src = read(f);
  const marks = [...src.matchAll(/\{\{\s*([A-Z0-9_]+)\s*\}\}/g)].map((m) => m[1]);
  if (marks.length) fail(f, `نص نائب لم يُملأ: ${[...new Set(marks)].join(', ')}`);
  if (/\bTODO\b|\bFIXME\b|lorem ipsum/i.test(src)) fail(f, 'أثر عمل غير منتهٍ (TODO/FIXME/lorem)');
}

/* ── 2. لا سر في مستودع عام ─────────────────────────────────────────── */
const SECRET_PATTERNS = [
  /* قراءة الاسم من متغيّرات البيئة سليمة؛ الخطر هو إسناد قيمة حرفية له. */
  [/service_role[^\n]{0,40}[=:]\s*['"][A-Za-z0-9_\-.]{20,}['"]/i, 'قيمة service_role مكتوبة حرفياً'],
  [/\bsk_live_[A-Za-z0-9]{10,}/,         'مفتاح Stripe حيّ'],
  [/\bey[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/, 'رمز JWT كامل'],
  [/WEBHOOK_KEY\s*[=:]\s*['"][^'"]{8,}/, 'قيمة WEBHOOK_KEY مكتوبة'],
  [/p_key\s*[:=]\s*['"][^'"]{8,}/,       'مفتاح لوحة الإحصاءات مكتوب'],
];
for (const f of [...pages, 'supabase/functions/whop-webhook/index.ts'].filter((x) => existsSync(join(ROOT, x)))) {
  const src = read(f);
  for (const [re, label] of SECRET_PATTERNS) {
    /* المفتاح العلني (anon/publishable) مقصود ومحميّ بـRLS — لا يُعدّ سراً. */
    const m = src.match(re);
    if (m && !/anon|publishable/i.test(src.slice(Math.max(0, m.index - 120), m.index))) {
      fail(f, `احتمال تسريب سر: ${label}`);
    }
  }
}

/* ── 3. كل سكربت مضمّن يُحلَّل بلا خطأ صياغة ────────────────────────── */
for (const f of pages) {
  const src = read(f);
  let i = 0;
  for (const m of src.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1] || '', code = m[2];
    if (/\bsrc=/i.test(attrs)) continue;
    if (/type\s*=\s*["']?application\/ld\+json/i.test(attrs)) {
      try { JSON.parse(code); } catch (e) { fail(f, `JSON-LD غير صالح: ${e.message}`); }
      continue;
    }
    i++;
    if (!code.trim()) continue;
    try { new vm.Script(code, { filename: `${f}#${i}` }); }
    catch (e) { fail(f, `خطأ صياغة في السكربت #${i}: ${e.message}`); }
  }
}

/* ── 4. كل رابط داخلي يشير إلى ملف موجود ───────────────────────────── */
for (const f of pages) {
  const src = read(f);
  const base = dirname(join(ROOT, f));
  for (const m of src.matchAll(/(?:href|src)\s*=\s*["']([^"'#?]+)["']/gi)) {
    const href = m[1];
    if (/^(https?:|mailto:|tel:|data:|blob:|\/\/)/i.test(href)) continue;
    const target = href.endsWith('/') ? join(base, href, 'index.html') : join(base, href);
    if (!existsSync(target)) fail(f, `رابط داخلي مكسور: ${href}`);
  }
}

/* ── 5. ضمان TREC 535.155 ما زال صحيحاً ─────────────────────────────
   نبيع للمكتب أن اسم الوسيط لا يقل أبداً عن نصف أكبر بيانات تواصل للوكيل.
   هذا الضمان يعتمد على أن CONTACT_MAX_PX يطابق أحجام الخطوط المكتوبة فعلاً
   في دوال القوالب. تغيير حجم خط في قالب بلا تحديث الخريطة يُبطل الضمان
   **بصمت** — وهو بالضبط نوع العطل الذي كلّف هذا المشروع شهراً من قبل.
   هذا الفحص يجعل ذلك مستحيلاً. */
{
  const f = 'en/app.html';
  if (existsSync(join(ROOT, f))) {
    const src = read(f);
    const mapM = src.match(/CONTACT_MAX_PX\s*=\s*\{([^}]*)\}/);
    if (!mapM) fail(f, 'CONTACT_MAX_PX غير موجود — إنفاذ قاعدة TREC مفقود');
    else {
      const declared = {};
      for (const m of mapM[1].matchAll(/(\w+)\s*:\s*(\d+)/g)) declared[m[1]] = +m[2];

      /* اسم الدالة لكل قالب كما هو مربوط في كائن templates */
      const FN = { modern:'tplModern', luxury:'tplLuxury', clean:'tplClean',
                   card:'tplCard', gallery:'tplGallery', strip:'tplStrip',
                   thumb:'tplThumb' };

      for (const [tpl, fn] of Object.entries(FN)) {
        const start = src.indexOf(`function ${fn}(`);
        if (start < 0) { fail(f, `دالة القالب ${fn} غير موجودة`); continue; }
        /* حتى بداية الدالة التالية أو نهاية كتلة القوالب */
        const nexts = Object.values(FN)
          .map((o) => src.indexOf(`function ${o}(`, start + 1))
          .filter((x) => x > 0);
        const end = nexts.length ? Math.min(...nexts) : src.indexOf('const templates', start);
        const body = src.slice(start, end > start ? end : src.length);

        /* أكبر حجم خط يظهر قبل رسم اسم الوكيل أو جواله داخل هذه الدالة */
        /* النافذة تمتد بعد السطر أيضاً: بعض القوالب تجمع الاسم والجوال في
           مصفوفة أولاً ثم تحسب الحجم بـfitText بعد عدة أسطر (gallery). */
        let max = 0;
        const lines = body.split('\n');
        lines.forEach((line, idx) => {
          if (!/d\.(agent|phone)/.test(line)) return;
          for (let k = Math.max(0, idx - 4); k <= Math.min(lines.length - 1, idx + 8); k++) {
            if (!/c\.font|fitText/.test(lines[k])) continue;   // أحجام الخطوط فقط
            for (const s of lines[k].matchAll(/(\d+(?:\.\d+)?)\s*\*\s*s\b/g)) {
              max = Math.max(max, +s[1]);
            }
          }
        });

        if (!max) { notes.push(`${tpl}: لم يُعثر على حجم خط لبيانات الوكيل — تحقّق يدوياً`); continue; }
        if (declared[tpl] === undefined) fail(f, `CONTACT_MAX_PX ينقصه القالب "${tpl}"`);
        else if (declared[tpl] < max) {
          fail(f, `ضمان TREC مكسور: القالب "${tpl}" يرسم بيانات الوكيل بـ${max}px `
                + `بينما CONTACT_MAX_PX يقول ${declared[tpl]}. `
                + `اسم الوسيط سيصغر عن نصف الحجم المطلوب. حدّث الخريطة.`);
        } else if (declared[tpl] > max) {
          notes.push(`${tpl}: CONTACT_MAX_PX=${declared[tpl]} أكبر من المرصود ${max}px — آمن لكنه أكبر من اللازم`);
        }
      }
    }
  }
}

/* ── 6. لا دليل اجتماعي ملفَّق ─────────────────────────────────────── */
for (const f of pages) {
  const src = read(f).replace(/<!--[\s\S]*?-->/g, '');
  if (/\b(\d{1,3}(,\d{3})*|\d+)\+?\s*(happy|satisfied)\s+(agents|customers|brokerages)/i.test(src))
    fail(f, 'ادعاء عدد عملاء — لا يُكتب رقم قبل وجوده فعلاً');
  if (/\btestimonial\b/i.test(src)) fail(f, 'قسم آراء عملاء — لا يوجد عملاء بعد');
}

/* ── التقرير ──────────────────────────────────────────────────────── */
console.log(`\nفحص ما قبل النشر — ${pages.length} صفحة\n${'─'.repeat(46)}`);
for (const n of notes) console.log(`  ملاحظة  ${n}`);
if (notes.length) console.log('');
if (!problems.length) {
  console.log('  ✅ كل الفحوصات نجحت — صالح للنشر\n');
  process.exit(0);
}
const byFile = {};
for (const p of problems) (byFile[p.file] ||= []).push(p.msg);
for (const [f, msgs] of Object.entries(byFile)) {
  console.log(`\n  ❌ ${f}`);
  msgs.forEach((m) => console.log(`     · ${m}`));
}
console.log(`\n  ${problems.length} مشكلة — لا تنشر.\n`);
process.exit(1);
