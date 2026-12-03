/* ============================================================================
   عقاري ديزاين — طبقة توافق رقيقة فوق Firebase

   لماذا طبقة توافق بدل إعادة كتابة المحرّرين؟
   المحرّران app.html و en/app.html ملفان مستقلان بحجم ~115 كيلوبايت لكلٍّ،
   وفيهما 50 موضعاً يمسّ قاعدة البيانات. إعادة كتابتها يدوياً مرّتين هي
   بالضبط الخطأ الذي يكرّره هذا المشروع (ثمن قرار «نسختان لا i18n»).
   بهذه الطبقة يبقى شكل الاستدعاءات كما هو، ويُصحَّح السلوك في مكان واحد.

   ⚠️ هذه ليست محاكاة عامة لـSupabase. تدعم **بالضبط** الأشكال العشرة
   المستخدمة في هذا المشروع، وترمي خطأً صريحاً عند أي شكل آخر — الفشل
   الصاخب مقصود: الأعطال الصامتة هي التي كلّفت هذا المشروع شهراً وعميلاً.

   ⚠️ أخطر فرق عن Supabase: لا توجد RLS هنا.
   في Supabase كان `from('downloads').select(count)` يرجع صفوف المستخدم
   وحده **لأن RLS صفّتها ضمنياً** — بلا أي شرط في الكود. في Firestore لا
   يوجد ما يفعل ذلك تلقائياً، فلو نُقل الاستعلام حرفياً لعدّ تحميلات كل
   العملاء وانهار حدّ الباقة. لذلك تُحقن تصفية user_id هنا صراحةً،
   وتُفرَض مرّة أخرى في firestore.rules. الطبقتان معاً لا إحداهما.
   ========================================================================= */
(function () {
  'use strict';

  if (!window.FIREBASE_CONFIG) {
    console.error('[fb] FIREBASE_CONFIG غير معرّف — يجب تعريفه قبل fb.js');
    return;
  }

  firebase.initializeApp(window.FIREBASE_CONFIG);
  var auth = firebase.auth();
  var db   = firebase.firestore();

  /* الجلسة تبقى بعد إغلاق المتصفح — كما كان سلوك Supabase */
  auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(function () {});

  function uid() {
    return auth.currentUser ? auth.currentUser.uid : null;
  }

  /* يحوّل مستخدم Firebase إلى شكل مستخدم Supabase الذي يتوقّعه الكود:
     الكود يقرأ user.id و user.email فقط. */
  function shape(u) {
    if (!u) return null;
    return { id: u.uid, email: u.email, _fb: u };
  }

  function err(e) {
    /* الكود القائم يقرأ error.message ويعرضه للعميل، فنبقي الرسالة مفهومة */
    var map = {
      'auth/email-already-in-use': 'هذا البريد مسجّل مسبقاً — سجّل الدخول بدل إنشاء حساب',
      'auth/invalid-email': 'صيغة البريد غير صحيحة',
      'auth/weak-password': 'كلمة المرور قصيرة — ٦ أحرف على الأقل',
      'auth/wrong-password': 'البريد أو كلمة المرور غير صحيحة',
      'auth/user-not-found': 'البريد أو كلمة المرور غير صحيحة',
      'auth/invalid-credential': 'البريد أو كلمة المرور غير صحيحة',
      'auth/too-many-requests': 'محاولات كثيرة — انتظر دقيقة ثم أعد المحاولة',
      'auth/network-request-failed': 'تعذّر الاتصال — تحقّق من الإنترنت'
    };
    return { message: (e && map[e.code]) || (e && e.message) || String(e), code: e && e.code };
  }

  /* ─────────────────────── الجداول ← المجموعات ───────────────────────
     profiles و subscriptions: معرّف المستند = معرّف المستخدم (علاقة 1:1).
     designs و downloads و events: معرّف تلقائي + حقل user_id.           */
  var DOC_PER_USER = { profiles: true, subscriptions: true };

  /* المجموعات التي يجب أن تُصفّى بالمستخدم دائماً — بديل RLS */
  var OWNED = { designs: true, downloads: true };

  /* يحوّل Timestamp وحده ويترك كل نوع آخر كما هو (لا يبتلع 0 ولا false ولا ''). */
  function tsToIso(v) {
    if (v && typeof v.toDate === 'function') return v.toDate().toISOString();
    return v;
  }

  /* ⚠️ تُحوَّل كل الطوابع الزمنية لا `created_at` وحده.
     Supabase كانت تُرجع الوقت نصاً ISO، وFirestore يُرجع كائن Timestamp.
     والكود المستهلك يكتب `new Date(x)` — وهي على الكائن = Invalid Date،
     و(Invalid Date > now) = false. فكان أثر ترك `current_period_end`
     بلا تحويل أن **اشتراكاً مدفوعاً نشطاً يُقرأ كمنتهٍ فيبقى المنتج مقفلاً**:
     يدفع العميل ولا يحصل على شيء. لا تُعِدها إلى حقل واحد. */
  function rowOf(snap) {
    if (!snap.exists) return null;
    var d = snap.data() || {};
    for (var k in d) {
      if (Object.prototype.hasOwnProperty.call(d, k)) d[k] = tsToIso(d[k]);
    }
    d.id = snap.id;
    return d;
  }

  /* ─────────────────────────── باني الاستعلام ─────────────────────────── */
  function Query(table) {
    this.t = table;
    this.filters = [];      // [[field, op, value], …]
    this.ord = null;
    this.lim = null;
    this.headCount = false;
    this.op = null;         // 'select' | 'insert' | 'upsert' | 'delete'
    this.payload = null;
    this.one = null;        // 'single' | 'maybeSingle'
  }

  Query.prototype.select = function (cols, opts) {
    this.op = this.op || 'select';
    if (opts && opts.head && opts.count) this.headCount = true;
    return this;
  };
  Query.prototype.insert = function (obj) { this.op = 'insert'; this.payload = obj; return this; };
  Query.prototype.upsert = function (obj) { this.op = 'upsert'; this.payload = obj; return this; };
  Query.prototype.delete = function () { this.op = 'delete'; return this; };
  Query.prototype.eq  = function (f, v) { this.filters.push([f, '==', v]); return this; };
  Query.prototype.gte = function (f, v) { this.filters.push([f, '>=', v]); return this; };
  Query.prototype.order = function (f, o) { this.ord = [f, (o && o.ascending === false) ? 'desc' : 'asc']; return this; };
  Query.prototype.limit = function (n) { this.lim = n; return this; };
  Query.prototype.single = function () { this.one = 'single'; return this; };
  Query.prototype.maybeSingle = function () { this.one = 'maybeSingle'; return this; };

  /* يجعل الباني قابلاً للانتظار بـawait تماماً كاستعلام Supabase */
  Query.prototype.then = function (resolve, reject) {
    return this.run().then(resolve, reject);
  };

  Query.prototype.run = function () {
    var self = this;
    return this._exec().catch(function (e) {
      console.error('[fb] فشل', self.t, self.op, e);
      return { data: null, error: err(e), count: null };
    });
  };

  Query.prototype._exec = function () {
    var self = this;
    var t = this.t;
    var u = uid();

    /* ───── إدراج ───── */
    if (this.op === 'insert') {
      var body = Object.assign({}, this.payload);
      if (!body.created_at) body.created_at = firebase.firestore.FieldValue.serverTimestamp();
      /* user_id يُثبَّت من الجلسة لا من المُدخل — لا يُسجّل أحد باسم غيره */
      if (u && Object.prototype.hasOwnProperty.call(body, 'user_id')) body.user_id = u;
      return db.collection(t).add(body).then(function (ref) {
        return { data: [{ id: ref.id }], error: null, count: null };
      });
    }

    /* ───── upsert (profiles فقط: مستند لكل مستخدم) ───── */
    if (this.op === 'upsert') {
      var p = Object.assign({}, this.payload);
      var id = p.id || u;
      delete p.id;
      if (!id) return Promise.reject(new Error('upsert بلا معرّف مستخدم'));
      return db.collection(t).doc(id).set(p, { merge: true }).then(function () {
        return { data: null, error: null, count: null };
      });
    }

    /* ───── حذف ───── */
    if (this.op === 'delete') {
      var byId = this.filters.filter(function (f) { return f[0] === 'id'; })[0];
      if (!byId) return Promise.reject(new Error('الحذف مدعوم بالمعرّف فقط'));
      return db.collection(t).doc(byId[1]).delete().then(function () {
        return { data: null, error: null, count: null };
      });
    }

    /* ───── قراءة مستند واحد بمعرّف المستخدم (profiles / subscriptions) ───── */
    if (DOC_PER_USER[t]) {
      var key = this.filters.filter(function (f) { return f[0] === 'id' || f[0] === 'user_id'; })[0];
      /* ⚠️ المرشِّح مُخزَّن [حقل, عامل, قيمة] — فـ key[1] هو '==' لا المعرّف.
         كان الناتج قراءة `subscriptions/==` فترفضها القواعد، فلا يُقرأ
         اشتراك أحد أبداً، فـ isPro() صفر دائماً: **من يدفع لا يُفتح له
         المنتج**. وينطبق ذلك على `profiles` فلا يعود اسم المكتب المحفوظ. */
      var docId = key ? key[2] : u;
      if (!docId) return Promise.resolve({ data: null, error: null, count: null });
      return db.collection(t).doc(docId).get().then(function (s) {
        var row = rowOf(s);
        if (self.one === 'single' && !row) throw new Error('لا يوجد سجل');
        return { data: row, error: null, count: null };
      });
    }

    /* ───── قراءة مستند واحد بمعرّفه (designs) ───── */
    var idf = this.filters.filter(function (f) { return f[0] === 'id'; })[0];
    if (idf && this.one) {
      return db.collection(t).doc(idf[1]).get().then(function (s) {
        var row = rowOf(s);
        if (!row) {
          if (self.one === 'single') throw new Error('لا يوجد سجل');
          return { data: null, error: null, count: null };
        }
        /* التحقّق من الملكية — RLS كانت تمنع قراءة سجل غيرك */
        if (OWNED[t] && row.user_id && row.user_id !== u) throw new Error('غير مصرّح');
        return { data: row, error: null, count: null };
      });
    }

    /* ───── قائمة / عدّ ───── */
    var q = db.collection(t);

    /* ⚠️ بديل RLS: تصفية إلزامية بالمستخدم. بدونها يرى العميل بيانات غيره
       ويُحتسب عليه تحميل الآخرين. تُفرَض ثانيةً في firestore.rules. */
    if (OWNED[t]) {
      if (!u) return Promise.resolve({ data: [], error: null, count: 0 });
      q = q.where('user_id', '==', u);
    }

    this.filters.forEach(function (f) {
      if (f[0] === 'user_id' && OWNED[t]) return;           // مضافة أصلاً
      var v = f[1] === '>=' && typeof f[2] === 'string' && /^\d{4}-/.test(f[2])
        ? new Date(f[2])                                     // ISO ← Timestamp
        : f[2];
      q = q.where(f[0], f[1], v);
    });

    if (this.ord) q = q.orderBy(this.ord[0], this.ord[1]);
    if (this.lim) q = q.limit(this.lim);

    if (this.headCount) {
      return q.get().then(function (snap) {
        return { data: null, error: null, count: snap.size };
      });
    }

    return q.get().then(function (snap) {
      var rows = snap.docs.map(rowOf);
      if (self.one) {
        if (!rows.length && self.one === 'single') throw new Error('لا يوجد سجل');
        return { data: rows[0] || null, error: null, count: rows.length };
      }
      return { data: rows, error: null, count: rows.length };
    });
  };

  /* ─────────────────────────── الواجهة العامة ─────────────────────────── */
  window.sb = {
    from: function (table) { return new Query(table); },

    auth: {
      getSession: function () {
        /* Firebase يستعيد الجلسة لا تزامنياً — ننتظر أول إشعار مؤكَّد.
           إرجاع null قبل الاستعادة كان سيُظهر المحرّر كأن العميل خارج حسابه. */
        return new Promise(function (res) {
          var off = auth.onAuthStateChanged(function (u) {
            off();
            res({ data: { session: u ? { user: shape(u) } : null }, error: null });
          });
        });
      },

      onAuthStateChange: function (cb) {
        var un = auth.onAuthStateChanged(function (u) {
          cb(u ? 'SIGNED_IN' : 'SIGNED_OUT', u ? { user: shape(u) } : null);
        });
        return { data: { subscription: { unsubscribe: un } } };
      },

      signUp: function (c) {
        return auth.createUserWithEmailAndPassword(c.email, c.password)
          .then(function (r) { return { data: { user: shape(r.user) }, error: null }; })
          .catch(function (e) { return { data: null, error: err(e) }; });
      },

      signInWithPassword: function (c) {
        return auth.signInWithEmailAndPassword(c.email, c.password)
          .then(function (r) { return { data: { user: shape(r.user) }, error: null }; })
          .catch(function (e) { return { data: null, error: err(e) }; });
      },

      signOut: function () {
        return auth.signOut().then(function () { return { error: null }; });
      },

      resetPasswordForEmail: function (email) {
        return auth.sendPasswordResetEmail(email)
          .then(function () { return { error: null }; })
          .catch(function (e) { return { error: err(e) }; });
      },

      updateUser: function (o) {
        if (!auth.currentUser) return Promise.resolve({ error: { message: 'لا توجد جلسة' } });
        return auth.currentUser.updatePassword(o.password)
          .then(function () { return { error: null }; })
          .catch(function (e) { return { error: err(e) }; });
      },

      refreshSession: function () {
        if (!auth.currentUser) return Promise.resolve({ error: { message: 'لا توجد جلسة' } });
        return auth.currentUser.getIdToken(true)
          .then(function () { return { error: null }; })
          .catch(function (e) { return { error: err(e) }; });
      }
    }
  };
})();
