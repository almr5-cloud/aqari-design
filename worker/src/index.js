/* ============================================================================
   عقاري ديزاين — جسر Whop ولوحة الإحصاءات على Cloudflare Workers

   لماذا Cloudflare لا Firebase Cloud Functions؟
   Cloud Functions تتطلب خطة Blaze ببطاقة ائتمانية. هذا الـWorker مجاني
   تماماً بلا بطاقة (100 ألف طلب يومياً)، وهو كل ما يحتاجه المشروع من خادم.

   مسارات:
     POST /whop?key=<WEBHOOK_KEY>   ← إشعارات Whop
     GET  /stats?key=<STATS_KEY>    ← تغذية لوحة الإحصاءات

   ⚠️ دروس منقولة من الجسر السابق — لا تُلغِ أياً منها:
   1) لا رموز هروب (\w أو \.) في التعبيرات النمطية. لصقها عبر أدوات وسيطة
      كسرها مرة فصار البريد لا يُستخرج أبداً وأُهملت كل الإشعارات بصمت،
      وكلّف ذلك أول عميل. استُبدلت بأصناف أحرف صريحة.
   2) البريد يُستخرج بمسح عميق للحمولة كلها — شكل حمولة Whop يتغيّر
      بين الإصدارات ولا يُعتمد على مسار ثابت.
   3) أسماء الأحداث تُقبل بالنقطة والشرطة السفلية والعادية معاً: واجهة
      Whop تعرضها بشرطة سفلية بينما يرسلها بنقطة.
   4) كل إشعار يُسجَّل في webhook_log مهما كانت نتيجته — هذا وحده ما جعل
      تشخيص الأعطال السابقة ممكناً.
   5) يُرجَع 200 دائماً حتى لا يعيد Whop المحاولة بلا فائدة.

   الأسرار تُضبط بـwrangler secret put ولا تُكتب هنا أبداً — الملف عام.
   ========================================================================= */

/* بلا رموز هروب — مقصود (انظر الدرس 1) */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+[.][A-Za-z0-9.-]+/;

const ACTIVATE_RE = /payment[._-]?succeeded|payment[._-]?success|went[._-]?valid|membership[._-]?activated|membership[._-]?created|invoice[._-]?paid|subscription[._-]?created|subscription[._-]?activated/i;
const DEACTIVATE_RE = /went[._-]?invalid|membership[._-]?deactivated|membership[._-]?cancelled|membership[._-]?canceled|subscription[._-]?cancelled|expired|terminated/i;

/* رمز الوصول صالح ساعة — نخزّنه بين الطلبات لتفادي توقيع JWT كل مرة */
let tokenCache = { value: null, exp: 0 };

/* ───────────────────────── مصادقة حساب الخدمة ───────────────────────── */

function b64url(buf) {
  let s = '';
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/[+]/g, '-').replace(/[/]/g, '_').replace(/[=]+$/, '');
}

function pemToBuf(pem) {
  /* مفتاح حساب الخدمة يُلصق غالباً بـ\n حرفية بدل أسطر حقيقية */
  const body = pem
    .replace(/[\\]n/g, '\n')
    .replace(/-----[A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const raw = atob(body);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out.buffer;
}

async function accessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache.value && tokenCache.exp > now + 60) return tokenCache.value;

  const scope = [
    'https://www.googleapis.com/auth/datastore',
    'https://www.googleapis.com/auth/identitytoolkit',
    'https://www.googleapis.com/auth/firebase.database'
  ].join(' ');

  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64url(new TextEncoder().encode(JSON.stringify({
    iss: env.FIREBASE_CLIENT_EMAIL,
    scope,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  })));

  const key = await crypto.subtle.importKey(
    'pkcs8', pemToBuf(env.FIREBASE_PRIVATE_KEY),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(header + '.' + claim)
  );
  const jwt = header + '.' + claim + '.' + b64url(sig);

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + jwt
  });
  const j = await res.json();
  if (!j.access_token) throw new Error('TOKEN_FAILED: ' + JSON.stringify(j).slice(0, 200));

  tokenCache = { value: j.access_token, exp: now + 3300 };
  return j.access_token;
}

/* ───────────────────────── Firestore عبر REST ───────────────────────── */

function docBase(env) {
  return 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID +
         '/databases/(default)/documents';
}

/* ترميز قيم Firestore — لكلّ نوع غلافه */
function enc(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v)
    ? { integerValue: String(v) } : { doubleValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
  if (typeof v === 'object') {
    const f = {};
    for (const k of Object.keys(v)) f[k] = enc(v[k]);
    return { mapValue: { fields: f } };
  }
  return { stringValue: String(v) };
}

function dec(v) {
  if (!v) return null;
  if ('stringValue'    in v) return v.stringValue;
  if ('integerValue'   in v) return Number(v.integerValue);
  if ('doubleValue'    in v) return v.doubleValue;
  if ('booleanValue'   in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue'      in v) return null;
  if ('arrayValue'     in v) return (v.arrayValue.values || []).map(dec);
  if ('mapValue'       in v) {
    const o = {};
    const f = v.mapValue.fields || {};
    for (const k of Object.keys(f)) o[k] = dec(f[k]);
    return o;
  }
  return null;
}

function fields(obj) {
  const f = {};
  for (const k of Object.keys(obj)) f[k] = enc(obj[k]);
  return f;
}

async function setDoc(env, path, obj, merge) {
  const tok = await accessToken(env);
  let url = docBase(env) + '/' + path;
  if (merge) {
    url += '?' + Object.keys(obj).map(k => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  }
  const r = await fetch(url, {
    method: 'PATCH',
    headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
    body: JSON.stringify({ fields: fields(obj) })
  });
  if (!r.ok) throw new Error('FIRESTORE_' + r.status + ': ' + (await r.text()).slice(0, 180));
  return r.json();
}

async function addDoc(env, coll, obj) {
  const tok = await accessToken(env);
  const r = await fetch(docBase(env) + '/' + coll, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
    body: JSON.stringify({ fields: fields(obj) })
  });
  if (!r.ok) throw new Error('FIRESTORE_' + r.status + ': ' + (await r.text()).slice(0, 180));
  return r.json();
}

/* يجلب مجموعة كاملة مع ترقيم الصفحات.
   مقبول هنا لأن الأحجام بالمئات؛ لو تجاوزت عشرات الآلاف فاستبدله
   بعدّادات مجمَّعة بدل القراءة الكاملة. */
async function listAll(env, coll, cap) {
  const tok = await accessToken(env);
  const out = [];
  let page = '';
  for (let i = 0; i < 40; i++) {
    const url = docBase(env) + '/' + coll + '?pageSize=300' + (page ? '&pageToken=' + page : '');
    const r = await fetch(url, { headers: { authorization: 'Bearer ' + tok } });
    if (!r.ok) break;
    const j = await r.json();
    for (const d of (j.documents || [])) {
      const o = {};
      const f = d.fields || {};
      for (const k of Object.keys(f)) o[k] = dec(f[k]);
      o.id = d.name.split('/').pop();
      out.push(o);
    }
    page = j.nextPageToken || '';
    if (!page || (cap && out.length >= cap)) break;
  }
  return out;
}

/* ─────────────── البحث عن مستخدم بالبريد في Firebase Auth ─────────────── */

async function uidByEmail(env, email) {
  const tok = await accessToken(env);
  const r = await fetch(
    'https://identitytoolkit.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID +
    '/accounts:lookup',
    {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
      body: JSON.stringify({ email: [email] })
    }
  );
  if (!r.ok) throw new Error('LOOKUP_' + r.status + ': ' + (await r.text()).slice(0, 160));
  const j = await r.json();
  return (j.users && j.users[0]) ? j.users[0].localId : null;
}

/* ─────────────────────────── جسر Whop ─────────────────────────── */

async function handleWhop(req, env) {
  let action = '', email = null, result = '', payload = null;

  try {
    if (req.method !== 'POST') return new Response('ok', { status: 200 });

    const body = await req.json();
    payload = body;
    action = String(body.action ?? body.event ?? body.type ?? '');

    /* مسح عميق للحمولة كلها بحثاً عن كل بريد (الدرس 2).

       ⚠️ كان يأخذ `found[0]` — أوّل بريد في ترتيب المسح، لا بريد الحساب
       بالضرورة. ولو حملت الحمولة بريدين (Apple Pay مع «إخفاء بريدي»
       يولّد عنواناً وسيطاً على privaterelay.appleid.com) لاختير الخطأ،
       فيصير user_not_found: **يدفع العميل ولا يُفعَّل، ولا يصل تنبيه**.
       الآن نجمعها كلها ونجرّبها بالترتيب حتى يُعرَف أحدها. */
    const found = [];
    (function walk(o) {
      if (!o) return;
      if (typeof o === 'string') {
        const m = o.match(EMAIL_RE);
        if (m) {
          const e = m[0].toLowerCase();
          if (found.indexOf(e) === -1) found.push(e);
        }
      } else if (typeof o === 'object') {
        for (const v of Object.values(o)) walk(v);
      }
    })(body);

    /* البرد الوسيطة تُؤخَّر لا تُحذف: لو كان العميل مسجّلاً بها فعلاً
       فهي بريده الحقيقي عندنا، لكنها آخر ما يُجرَّب. */
    const relay = e => /@privaterelay\.appleid\.com$/i.test(e)
                    || /@.*\.?icloud\.com$/i.test(e) && /^[a-z0-9]{10,}$/i.test(e.split('@')[0]);
    const candidates = found.filter(e => !relay(e)).concat(found.filter(relay));
    email = candidates[0] || null;

    const activate   = ACTIVATE_RE.test(action);
    const deactivate = DEACTIVATE_RE.test(action);

    if (!email) {
      result = 'NO_EMAIL_IN_PAYLOAD | action=' + action;
    } else if (!activate && !deactivate) {
      result = 'IGNORED_ACTION: ' + action + ' | email=' + email;
    } else {
      /* تُجرَّب كل البرد المرشَّحة لا الأول وحده: أول بريد يُعرَف هو
         صاحب الحساب، فلا يسقط الدفع لأن الحمولة حملت عنواناً آخر. */
      let uid = null;
      for (const cand of candidates) {
        uid = await uidByEmail(env, cand);
        if (uid) { email = cand; break; }
      }
      if (!uid) {
        /* لا بريد من الحمولة مسجّل — يظهر هنا فوراً ويُفعَّل يدوياً في ثوانٍ */
        result = 'user_not_found: ' + candidates.join(' | ');
      } else {
        const end = new Date(Date.now() + 32 * 86400000);
        await setDoc(env, 'subscriptions/' + uid, {
          user_id: uid,
          email: email,
          plan: 'pro',
          status: activate ? 'active' : 'inactive',
          provider: 'whop',
          provider_ref: String(body?.data?.id ?? ''),
          current_period_end: activate ? end : new Date(0),
          updated_at: new Date()
        }, true);
        result = 'OK: ' + (activate ? 'activated:' : 'deactivated:') + uid;
      }
    }
  } catch (e) {
    result = 'EXCEPTION: ' + (e && e.message ? e.message : String(e));
  }

  /* التسجيل لا يجب أن يُفشل الاستجابة أبداً (الدرس 4) */
  try {
    await addDoc(env, 'webhook_log', {
      action,
      found_email: email,
      result,
      payload: JSON.stringify(payload).slice(0, 8000),
      received_at: new Date()
    });
  } catch (_) { /* متعمَّد */ }

  /* 200 دائماً (الدرس 5) */
  return new Response(result || 'ok', { status: 200 });
}

/* ─────────────────────── تغذية لوحة الإحصاءات ─────────────────────── */

async function handleStats(env) {
  const NOISE = ['internal', 'dev', 'localhost'];
  const now = Date.now();
  const d7  = now - 7 * 86400000;
  const d30 = now - 30 * 86400000;
  const today = new Date(); today.setHours(0, 0, 0, 0);

  const [events, downloads, subs, profiles] = await Promise.all([
    listAll(env, 'events', 12000),
    listAll(env, 'downloads', 12000),
    listAll(env, 'subscriptions', 2000),
    listAll(env, 'profiles', 2000)
  ]);

  const ts = r => new Date(r.created_at || r.received_at || 0).getTime();
  const real = events.filter(e => NOISE.indexOf(e.src) < 0);
  const cnt = (arr, k, since) =>
    arr.filter(e => e.kind === k && (!since || ts(e) >= since)).length;

  const byKey = (arr, f) => {
    const m = {};
    arr.forEach(e => { const k = f(e) || '—'; m[k] = (m[k] || 0) + 1; });
    return Object.keys(m).map(k => ({ k, n: m[k] })).sort((a, b) => b.n - a.n).slice(0, 12);
  };

  const visits30 = real.filter(e => e.kind === 'visit' && ts(e) >= d30);
  const daily = {};
  real.filter(e => e.kind === 'visit' && ts(e) >= d7).forEach(e => {
    const day = new Date(ts(e)).toISOString().slice(0, 10);
    daily[day] = (daily[day] || 0) + 1;
  });

  const activeSubs = subs.filter(s => s.status === 'active');
  const subByUid = {};
  subs.forEach(s => { subByUid[s.id] = s; });

  const customers = profiles.map(p => ({
    id: p.id,
    agent_name: p.agent_name || null,
    phone: p.phone || null,
    status: subByUid[p.id] ? subByUid[p.id].status : null,
    downloads: downloads.filter(d => d.user_id === p.id).length
  })).sort((a, b) => b.downloads - a.downloads);

  return Response.json({
    visits_today: real.filter(e => e.kind === 'visit' && ts(e) >= today.getTime()).length,
    visits_7d:    cnt(real, 'visit', d7),
    visits_total: cnt(real, 'visit'),
    app_open_7d:  cnt(real, 'app_open', d7),
    auth_open_7d: cnt(real, 'auth_open', d7),
    pay_click_7d: cnt(real, 'pay_click', d7),
    paywall_7d:   cnt(real, 'paywall', d7),
    support_7d:   real.filter(e => (e.kind === 'support_open' || e.kind === 'support_click') && ts(e) >= d7).length,
    download_clicks_7d: cnt(real, 'download', d7),
    internal_excluded_7d: events.filter(e => e.kind === 'visit' && NOISE.indexOf(e.src) >= 0 && ts(e) >= d7).length,
    signups_7d:    cnt(real, 'signup', d7),
    signups_total: cnt(real, 'signup'),
    subs_active:   activeSubs.length,
    downloads_7d:    downloads.filter(d => ts(d) >= d7).length,
    downloads_total: downloads.length,
    daily:     Object.keys(daily).sort().map(k => ({ k, n: daily[k] })),
    sources:   byKey(visits30, e => e.src),
    devices:   byKey(visits30, e => e.device),
    referrers: byKey(visits30.filter(e => e.ref), e => e.ref),
    customers: customers.slice(0, 60)
  });
}

/* ─────────────────────────── التوجيه ─────────────────────────── */

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const key = url.searchParams.get('key') || '';

    const cors = {
      'access-control-allow-origin': 'https://aqaridesign.com',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type'
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    if (url.pathname === '/whop') {
      /* يرفض كل شيء إن لم يُضبط السر — لا يُفتح الباب بالخطأ */
      if (!env.WEBHOOK_KEY || key !== env.WEBHOOK_KEY) {
        return new Response('unauthorized', { status: 401 });
      }
      return handleWhop(req, env);
    }

    if (url.pathname === '/stats') {
      if (!env.STATS_KEY || key !== env.STATS_KEY) {
        return new Response('unauthorized', { status: 401, headers: cors });
      }
      try {
        const r = await handleStats(env);
        Object.entries(cors).forEach(([k, v]) => r.headers.set(k, v));
        return r;
      } catch (e) {
        return new Response('error: ' + (e && e.message), { status: 500, headers: cors });
      }
    }

    return new Response('aqari worker', { status: 200 });
  }
};
