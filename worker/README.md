# جسر Whop + الإحصاءات — Cloudflare Worker

يحلّ محل Supabase Edge Function بعد الانتقال إلى Firebase.
**مجاني بلا بطاقة ائتمانية** — 100 ألف طلب يومياً.

| المسار | الوظيفة |
|---|---|
| `POST /whop?key=…` | إشعارات Whop ← تفعيل/إلغاء الاشتراك في Firestore |
| `GET /stats?key=…` | تغذية `stats.html` |

---

## لماذا Worker ولا Cloud Functions

دوال Firebase تتطلّب خطة **Blaze** ببطاقة ائتمانية حتى لو بقي الاستهلاك صفراً.
المشروع يحتاج خادماً لشيء واحد فقط — ويبهوك Whop — فلا معنى لربط بطاقة لأجله.

---

## 1) أسرار حساب الخدمة

من **Firebase Console → ⚙️ Project settings → Service accounts → Generate new private key**
يُنزَّل ملف JSON.

> 🔒 **هذا الملف سرّ حقيقي.** لا يُرفع إلى المستودع ولا يُلصق في أي محادثة.
> من يملكه يملك قاعدة بياناتك كاملة متجاوزاً كل قواعد الأمان.
> احفظه خارج مجلد المشروع، وإن تسرّب فاحذفه فوراً من Service accounts وولّد غيره.

خذ منه `project_id` و`client_email` و`private_key`.

---

## 2) ضبط الأسرار ونشر الـWorker

ولّد المفتاحين **بنفسك** — لا تطلبهما من أحد ولا تكتبهما في أي ملف:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

شغّله مرتين: الأول `WEBHOOK_KEY` والثاني `STATS_KEY`. **احفظهما عندك قبل المتابعة.**

```bash
cd worker
npx wrangler login
npx wrangler secret put WEBHOOK_KEY
npx wrangler secret put STATS_KEY
npx wrangler secret put FIREBASE_PROJECT_ID
npx wrangler secret put FIREBASE_CLIENT_EMAIL
npx wrangler secret put FIREBASE_PRIVATE_KEY
npx wrangler deploy
```

> عند `FIREBASE_PRIVATE_KEY` الصق قيمة `private_key` **كاملة** مع
> `-----BEGIN PRIVATE KEY-----` و`-----END PRIVATE KEY-----`.
> الـWorker يتحمّل `\n` الحرفية كما تأتي في ملف JSON.

النشر يطبع العنوان، مثل `https://aqari-bridge.<حسابك>.workers.dev`.

---

## 3) التحقّق قبل ربط Whop

```bash
curl -s "https://aqari-bridge.<حسابك>.workers.dev/whop?key=خطأ"
```
المتوقع `unauthorized`. لو ردّ غير ذلك فالسر لم يُضبط — **لا تربط Whop قبل إصلاحه.**

اختبار لا يمسّ أحداً — بريد غير مسجّل:

```bash
curl -X POST "https://aqari-bridge.<حسابك>.workers.dev/whop?key=<WEBHOOK_KEY>" -H "Content-Type: application/json" -d "{\"action\":\"payment_succeeded\",\"data\":{\"user\":{\"email\":\"test@example.com\"}}}"
```
المتوقع `user_not_found: test@example.com` — أي أن المفتاح والاتصال بـFirebase يعملان.

---

## 4) ربط Whop

**Whop → Developer → Webhooks → Edit** والعنوان:

```
https://aqari-bridge.<حسابك>.workers.dev/whop?key=<WEBHOOK_KEY>
```

**الأحداث الأربعة:** `payment_succeeded` · `membership_activated` · `membership_deactivated` · `invoice_paid`

> ⚠️ **لا تضف** `membership_created` — تُنشأ العضوية أحياناً قبل الدفع.
> ولا `payment_failed` — يطرد عميلاً ستنجح إعادة محاولته.
> ولا `membership_cancel_at_period_end_changed` — يقطع خدمةً دُفع ثمنها.
>
> 📌 Whop يرسل الأحداث **بنقطة** (`payment.succeeded`) رغم أن واجهته تعرضها
> بشرطة سفلية. الـWorker يقبل الصيغتين — لا تستبدله بمطابقة حرفية.

---

## 5) تفعيل اشتراك يدوياً

لو فشل التلقائي (يظهر في `webhook_log` كـ`user_not_found`):

```bash
curl -X POST "https://aqari-bridge.<حسابك>.workers.dev/whop?key=<WEBHOOK_KEY>" -H "Content-Type: application/json" -d "{\"action\":\"membership_activated\",\"data\":{\"user\":{\"email\":\"بريد_العميل\"}}}"
```

الردّ `OK: activated:<uid>`. و`user_not_found` يعني أن العميل لم ينشئ حساباً بعد
بهذا البريد — اطلب منه التسجيل أولاً ثم أعد الأمر.

---

## المتابعة والسجلّ

```bash
npx wrangler tail
```

وكل إشعار يُسجَّل في مجموعة `webhook_log` في Firestore مهما كانت نتيجته —
هذا وحده ما جعل تشخيص أعطال الدفع السابقة ممكناً. لا تُلغِ هذا التسجيل.
