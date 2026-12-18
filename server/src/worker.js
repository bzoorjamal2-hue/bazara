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
import { ensureJobTable, beat, clearBeat, startScheduler } from './jobs/scheduler.js';
import { drainVideos, stopVideos } from './utils/mediaWorker.js';
import { r2Enabled } from './utils/r2.js';

// مثل الخادم: خطأ عابر بمهمّة ما بيقتل العامل كلّه
process.on('unhandledRejection', (reason) => console.error('⚠️ unhandledRejection (عامل):', reason));
process.on('uncaughtException', (err) => console.error('⚠️ uncaughtException (عامل):', err));

async function main() {
  // القاعدة ممكن تكون نايمة (Neon) أو لسّا بتقوم — نحاول لحدّ ما تردّ
  for (let i = 0; ; i++) {
    try { await ensureJobTable(); break; } catch (e) {
      console.error('⏳ العامل بيستنّى القاعدة:', e.message);
      await new Promise((r) => setTimeout(r, Math.min(30_000, 2000 * 2 ** i)));
    }
  }
  await beat();
  setInterval(beat, 30_000);
  startScheduler('worker');
  // الفيديو: نفحص الطابور كلّ ٥ ثواني (الفيديو الجديد بيبلّش خلال ثوانٍ من رفعه)
  if (r2Enabled()) setInterval(() => { drainVideos(); }, 5_000);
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
