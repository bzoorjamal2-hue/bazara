// مُجدوِل المهام الخلفية — مشترك بين العامل المنفصل (src/worker.js) والخادم الرئيسي.
//
// ليش عامل منفصل: معالجة الفيديو (ffmpeg) ومزامنة شركات التوصيل والتقارير كانت تشتغل على
// نفس الخادم الي بيخدم الزبونات، بنصّ معالج و٥١٢ ميغا. فيديو ثقيل كان يبطّئ الموقع كلّه،
// ومرّة (٢٣ أيلول) أسقطه. هلّق بتشتغل على خدمة لحالها، والموقع ما بيحسّ فيها.
//
// كيف ما بتتكرّر المهمّة: كلّ مهمّة إلها سطر بجدول job_runs. قبل التشغيل "نحجز" الدور بجملة
// وحدة ذرّية (UPDATE ... WHERE last_run_at < now() - المدّة). مين ما كان أوّل — العامل أو
// الخادم أو نسخة ثانية — هو بس الي بيشغّلها. فما في إشعار بينبعت مرّتين.
//
// وإذا العامل وقف أو ما انعمل أصلاً: العامل بيكتب "نبضة" كلّ ٣٠ ثانية. الخادم الرئيسي بيشوف
// النبضة؛ إذا غابت أكتر من ٩٠ ثانية بياخد الشغل بنفسه. يعني ولا مهمّة بتضيع، والنشر قبل إنشاء
// خدمة العامل آمن تماماً (بيضلّ كلّ إشي شغّال مثل قبل).
import { query } from '../config/db.js';
import { syncAllConnectedStores } from '../controllers/opost.controller.js';
import { syncAllEpsStores } from '../controllers/eps.controller.js';
import { syncAllGoboxStores } from '../controllers/gobox.controller.js';
import { notifyAbandonedCheckouts } from '../controllers/abandoned.controller.js';
import { sendWeeklyReports } from '../utils/weeklyReport.js';
import { cleanupOldData } from '../utils/cleanup.js';
import { drainVideos, recoverStaleVideos } from '../utils/mediaWorker.js';
import { r2Enabled } from '../utils/r2.js';
import { reportError } from '../instrument.js';
import { HOST, HEARTBEAT, workerAlive } from './heartbeat.js';

export { beat, clearBeat, workerAlive, reportConfig } from './heartbeat.js';

// مزامنة الشحنات احتياط للـ webhooks (هي الطريق اللحظي) — نادرة لتوفير حوسبة Neon
const SYNC_MIN = Math.max(5, Number(process.env.BG_SYNC_MINUTES) || 30);

export const JOBS = [
  { name: 'opost-sync', everyMin: SYNC_MIN, run: syncAllConnectedStores },
  { name: 'eps-sync', everyMin: SYNC_MIN, run: syncAllEpsStores },
  { name: 'gobox-sync', everyMin: SYNC_MIN, run: syncAllGoboxStores },
  { name: 'abandoned-notify', everyMin: SYNC_MIN, run: notifyAbandonedCheckouts },
  // بتشتغل كلّ نصّ ساعة بس ما بتعمل إشي إلّا صباح الأحد، ومحمية من التكرار لكلّ متجر
  { name: 'weekly-report', everyMin: SYNC_MIN, run: sendWeeklyReports },
  { name: 'cleanup', everyMin: 24 * 60, run: cleanupOldData, prodOnly: true },
];

export async function ensureJobTable() {
  await query(`CREATE TABLE IF NOT EXISTS job_runs (
    name        VARCHAR(40) PRIMARY KEY,
    last_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_ok_at  TIMESTAMPTZ,
    last_ms     INTEGER,
    last_error  TEXT,
    host        VARCHAR(80) NOT NULL DEFAULT ''
  )`);
}

/** حجز دور المهمّة — true للي حجز أوّل فقط */
async function claim(job) {
  const r = await query(
    `INSERT INTO job_runs (name, last_run_at, host) VALUES ($1, now(), $3)
     ON CONFLICT (name) DO UPDATE SET last_run_at = now(), host = $3
       WHERE job_runs.last_run_at < now() - ($2::int * interval '1 minute')
     RETURNING name`,
    [job.name, job.everyMin, HOST]
  );
  return r.rowCount > 0;
}

async function runJob(job) {
  const t0 = Date.now();
  try {
    await job.run();
    await query('UPDATE job_runs SET last_ok_at = now(), last_ms = $2, last_error = NULL WHERE name = $1', [job.name, Date.now() - t0]).catch(() => {});
  } catch (e) {
    console.error(`⚠️ مهمّة ${job.name}:`, e.message);
    reportError(e);
    await query('UPDATE job_runs SET last_ms = $2, last_error = $3 WHERE name = $1', [job.name, Date.now() - t0, String(e.message).slice(0, 300)]).catch(() => {});
  }
}

/**
 * role = 'worker': العامل المنفصل — بيشغّل كلّ إشي.
 * role = 'web'   : الخادم الرئيسي — احتياط بس، بيشتغل فقط إذا ما في عامل حيّ.
 */
export function startScheduler(role) {
  let ticking = false;
  const prod = process.env.NODE_ENV === 'production';
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      if (role === 'web' && await workerAlive()) return; // العامل شغّال — مش شغلنا
      if (r2Enabled()) {
        recoverStaleVideos().catch(() => {});
        drainVideos(); // بالخلفية (فيديو واحد كلّ مرّة) — ما بنستنّاه
      }
      for (const job of JOBS) {
        if (job.prodOnly && !prod) continue;
        if (!(await claim(job).catch(() => false))) continue;
        await runJob(job);
      }
    } finally {
      ticking = false;
    }
  };
  // الخادم الرئيسي بيستنّى شوي أوّل الإقلاع، لتلحق نبضة العامل (إن وُجد) تبيّن
  setTimeout(tick, role === 'web' ? 45_000 : 5_000);
  setInterval(tick, 60_000);
}

/** لصفحة فحص الصحّة */
export async function jobsStatus() {
  const r = await query(
    `SELECT name, last_run_at, last_ok_at, last_ms, last_error, host FROM job_runs ORDER BY name`
  ).catch(() => ({ rows: [] }));
  const hb = r.rows.find((x) => x.name === HEARTBEAT);
  const cfg = r.rows.find((x) => x.name === '__worker_config');
  return {
    worker: hb && Date.now() - new Date(hb.last_run_at).getTime() < 90_000 ? 'alive' : 'absent (الخادم الرئيسي بيشغّل المهام)',
    // العامل موجود بس ناقصه متغيّرات (آخر ١٠ دقايق) — بيبيّن شو ناقص بالزبط
    ...(cfg?.last_error && Date.now() - new Date(cfg.last_run_at).getTime() < 10 * 60_000 ? { workerMissing: cfg.last_error } : {}),
    jobs: r.rows.filter((x) => !x.name.startsWith('__')).map((x) => ({
      name: x.name, lastRun: x.last_run_at, lastOk: x.last_ok_at, ms: x.last_ms, error: x.last_error || undefined, host: x.host,
    })),
  };
}
