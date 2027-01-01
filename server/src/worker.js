// العامل المنفصل لبازارا — خدمة Background Worker على Render، أمر التشغيل:
//   node src/worker.js
//
// بيشغّل: معالجة الفيديو (ffmpeg)، مزامنة شركات التوصيل (أوبوست/EPS/جوبوكس)، تذكير السلّات
// المتروكة، التقرير الأسبوعي، والتنظيف اليومي. الموقع نفسه (src/index.js) ما بيلمس هالشغل طول
// ما العامل حيّ — وإذا وقف، الموقع بيستلم لحاله (src/jobs/scheduler.js).
//
// بيحتاج نفس متغيّرات بيئة الخادم الرئيسي (DATABASE_URL، مفاتيح R2، البريد، مفتاح التشفير...).
import 'dotenv/config';
import './jobs/workerEnv.js';
import './instrument.js';
import './utils/httpGuard.js';
import pool from './config/db.js';
import { ensureJobTable, beat, clearBeat, startScheduler, reportConfig } from './jobs/scheduler.js';
import { drainVideos, stopVideos, backfillSmallPosters } from './utils/mediaWorker.js';
import { r2Enabled } from './utils/r2.js';

// مثل الخادم: خطأ عابر بمهمّة ما بيقتل العامل كلّه
process.on('unhandledRejection', (reason) => console.error('⚠️ unhandledRejection (عامل):', reason));
process.on('uncaughtException', (err) => console.error('⚠️ uncaughtException (عامل):', err));

// العامل ما بيستلم الشغل من الموقع إلّا وهو كامل الإعداد. لو ناقصه مفتاح، كان رح "يستلم"
// ويفشل بصمت: فيديوهات ما بتتعالج، ومزامنة توصيل ما بتفكّ تشفير الحسابات. فبدل هيك:
// بيكتب الناقص بالقاعدة (بيبيّن بـ /api/health/full) وبيضلّ ساكت، والموقع بيكمل الشغل.
function missingConfig() {
  const has = (k) => Boolean(process.env[k]);
  const miss = [];
  if (!has('DATABASE_URL') && !has('PGHOST')) miss.push('DATABASE_URL');
  if (!has('OPOST_ENC_KEY') && !has('JWT_SECRET')) miss.push('JWT_SECRET');
  for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) if (!has(k)) miss.push(k);
  for (const k of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY']) if (!has(k)) miss.push(k);
  if (!has('RESEND_API_KEY') && !has('BREVO_API_KEY') && !has('EMAIL_USER')) miss.push('RESEND_API_KEY');
  return miss;
}

async function main() {
  // القاعدة ممكن تكون نايمة (Neon) أو لسّا بتقوم — نحاول لحدّ ما تردّ
  for (let i = 0; ; i++) {
    try { await ensureJobTable(); break; } catch (e) {
      // رسالة pg ممكن تكون فاضية (AggregateError لما ما في رابط فيحاول localhost) — نوضّح السبب
      let host = '';
      try { host = new URL(process.env.DATABASE_URL || '').hostname; } catch { host = ''; }
      console.error(`⏳ العامل بيستنّى القاعدة — DATABASE_URL ${process.env.DATABASE_URL ? `موجود (المضيف: ${host || 'رابط غير صالح'})` : 'مش موجود!'} — الخطأ: ${e.code || ''} ${e.message || e.errors?.[0]?.message || String(e)}`);
      await new Promise((r) => setTimeout(r, Math.min(30_000, 2000 * 2 ** i)));
    }
  }
  const miss = missingConfig();
  await reportConfig(miss);
  if (miss.length) {
    console.error(`⚠️ العامل ناقصه متغيّرات: ${miss.join(', ')} — ما رح يستلم الشغل، والموقع بيكمل لحاله`);
    setInterval(() => reportConfig(miss), 5 * 60_000); // بنضلّ حيّين (بلا إعادة تشغيل متكرّرة) ونذكّر
    return;
  }
  await beat();
  setInterval(beat, 30_000);
  startScheduler('worker');
  // الفيديو: نفحص الطابور كلّ ٥ ثواني (الفيديو الجديد بيبلّش خلال ثوانٍ من رفعه)
  if (r2Enabled()) setInterval(() => { drainVideos(); }, 5_000);
  // الأغلفةُ الصغيرةُ للفيديوهاتِ القديمة: دقيقةٌ بعد الإقلاع ثمّ كلَّ ساعة (ما اكتملَ يُتخطّى)
  if (r2Enabled()) {
    setTimeout(() => { backfillSmallPosters(); }, 60_000);
    setInterval(() => { backfillSmallPosters(); }, 60 * 60_000);
  }
  console.log(`🛠️ العامل شغّال${r2Enabled() ? ' (مع معالجة الفيديو)' : ''}`);
}

// إيقاف نظيف وقت النشر: الفيديو الحالي يرجع للطابور، والموقع بيستلم لحدّ ما يقوم العامل الجديد
let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  console.log(`🛑 العامل بيوقف (${sig})`);
  await stopVideos();
  await clearBeat();
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

main();
