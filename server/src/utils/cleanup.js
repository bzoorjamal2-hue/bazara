// تنظيف تلقائي للبيانات المؤقّتة القديمة — مرّة باليوم بالخلفية.
//
// ليش: هاي الجداول بتكبر للأبد إذا ما انمسحت (إشعارات، سجلّ عمليات المدير، مهام
// الفيديو، السلّات المتروكة، الستوريز المنتهية). جدول أكبر = فهارس أكبر = استعلامات
// أبطأ ومساحة أكثر على Neon (الخطّة بتحاسب على التخزين).
//
// ما بنلمس أبداً: الطلبات، المنتجات، الزبائن، الحسابات، المصاريف، محادثات إنستغرام —
// هاي بيانات تجارية لازم تضلّ.
//
// كلّ حذف على دفعات صغيرة (LIMIT) كي لا يقفل جدولاً كبيراً دفعة وحدة وقت الضغط.
import pool from '../config/db.js';

const RULES = [
  // الإشعارات المقروءة بعد شهرين، وأيّ إشعار بعد ٦ أشهر
  ['notifications', `read_at IS NOT NULL AND created_at < now() - interval '60 days'`],
  ['notifications', `created_at < now() - interval '180 days'`],
  // مهام معالجة الفيديو المنتهية (نجحت أو فشلت) بعد أسبوعين — الفيديو نفسه يبقى على R2
  ['media_jobs', `status IN ('done', 'failed') AND updated_at < now() - interval '14 days'`],
  // سلّات متروكة لم تكتمل خلال شهر — ما عاد إلها فائدة
  ['abandoned_checkouts', `updated_at < now() - interval '30 days'`],
  // ستوريز انتهت صلاحيتها من أكثر من أسبوع (ما بتظهر لحدا أصلاً)
  ['stories', `expires_at IS NOT NULL AND expires_at < now() - interval '7 days'`],
  // طلبات «أعلميني عند التوفّر» الي انبعت إشعارها من ٣ أشهر
  ['stock_requests', `restocked_at IS NOT NULL AND restocked_at < now() - interval '90 days'`],
  // سجلّ عمليات المدير — نحتفظ بسنة كاملة للمراجعة
  ['admin_actions', `created_at < now() - interval '365 days'`],
];

const BATCH = 5000;

export async function cleanupOldData() {
  const LOCK = 918273647; // نسخة وحدة بس تنظّف لو اشتغل أكثر من خادم
  // اتصال واحد ثابت: القفل الاستشاري مربوط بالاتصال، فالقفل وفكّه لازم يكونوا عليه نفسه
  const client = await pool.connect();
  const query = (sql, params) => client.query(sql, params);
  const got = await query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]).catch(() => null);
  if (!got?.rows[0]?.ok) { client.release(); return null; }
  const report = {};
  try {
    for (const [table, where] of RULES) {
      let total = 0;
      for (let round = 0; round < 40; round++) { // حدّ أعلى ٢٠٠ ألف صف بالتشغيلة
        // ctid: أسرع طريقة لحذف دفعة من الصفوف بلا الاعتماد على نوع المفتاح
        const r = await query(
          `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ${where} LIMIT ${BATCH})`
        ).catch((e) => { console.error(`cleanup ${table}:`, e.message); return { rowCount: 0 }; });
        total += r.rowCount || 0;
        if ((r.rowCount || 0) < BATCH) break;
      }
      if (total) report[table] = (report[table] || 0) + total;
    }
    if (Object.keys(report).length) console.log('🧹 تنظيف البيانات القديمة:', report);
    return report;
  } finally {
    await query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
    client.release();
  }
}
