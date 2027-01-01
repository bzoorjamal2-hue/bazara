// محرّكُ وسائطِ بازارا — معالجةُ الفيديو.
//
// ما كان كلاوديناري يفعلُه عند كلِّ تسليم (f_mp4,vc_h264) نفعلُه نحن مرّةً واحدةً عند الرفع:
// أصلُ الآيفون ‎.mov بترميز HEVC لا يشغّلُه كروم ولا أندرويد، فيُحوَّلُ إلى MP4/H.264 بدقّةِ
// ٧٢٠ (الضلعُ الأقصر) وثلاثين إطاراً، مع صورةِ غلاف. النتيجةُ ٥–١٠ ميغا بدلَ ٥٠–١٠٠،
// فتتّسعُ عشرةُ غيغا R2 لمئاتِ المنتجات. ثمّ يُحذَفُ الأصل.
//
// وفيديو الآيفون مصوَّرٌ HDR (HLG/Dolby Vision) منذ آيفون ١٢: تحويلُه إلى ٨ بتّ بلا مطابقةِ
// ألوانٍ يُخرجُه باهتاً رمادياً. نكشفُه من وصفِ الملفّ ونمرّرُه بـtonemap قبلَ التصغير.
//
// الطابورُ بقاعدةِ البيانات (media_jobs) لا بالذاكرة، ومَن يعالجُ يحجزُ المهمّةَ بقفلِ سطرٍ
// (FOR UPDATE SKIP LOCKED) — فالعاملُ المنفصلُ (src/worker.js) والخادمُ الرئيسيُّ (احتياطاً حين
// يغيبُ العامل) لا يعالجانِ نفسَ الفيديو أبداً. والمعالِجُ يُحدّثُ updated_at كلَّ دقيقة؛ مهمّةٌ
// توقّفَ نبضُها ٣ دقائق ماتَ صاحبُها (نشرٌ جديد/نفادُ ذاكرة) فتعودُ للطابور — مرّةً واحدة.
// ومهمّةٌ واحدةٌ في كلِّ وقتٍ لكلِّ نسخة: الخادمُ صغير، ومهمّتانِ متوازيتانِ تُبطئانِ الاثنتين.

import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import ffmpegPath from 'ffmpeg-static';
import { query } from '../config/db.js';
import { signedGet, putObject, deleteObject, listKeys, publicUrl } from './r2.js';
import { workerAlive } from '../jobs/heartbeat.js';

export const videoKey = (id, name) => `v/${id}/${name}`;
let busy = false;
let current = null; // معرّف الفيديو قيد المعالجة بهالنسخة (لإرجاعه للطابور عند الإيقاف)
let stopping = false;

/** يشغّلُ ffmpeg ويعيدُ stderr — مهلةٌ قصوى ١٥ دقيقة كي لا يعلقَ الطابورُ على ملفٍّ معطوب */
function ff(args, { allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ['-hide_banner', ...args]);
    let err = '';
    p.stderr.on('data', (d) => { err += d; if (err.length > 200_000) err = err.slice(-100_000); });
    const t = setTimeout(() => p.kill('SIGKILL'), 15 * 60 * 1000);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code === 0 || allowFail) resolve(err);
      else reject(new Error(err.split('\n').filter(Boolean).slice(-3).join(' | ') || `ffmpeg ${code}`));
    });
  });
}

// الضلعُ الأقصرُ ٧٢٠ (لا العرض): الطوليُّ 1080×1920 ← 720×1280، والعريضُ 1920×1080 ← 1280×720.
// ولا تكبيرَ لما هو أصغرُ أصلاً.
const SCALE = "scale='if(gt(iw,ih),-2,min(720,iw))':'if(gt(iw,ih),min(720,ih),-2)'";
const TONEMAP = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

// الترتيبُ يصنعُ الفرق: الإطاراتُ أوّلاً (٦٠ ← ٣٠) ثمّ التصغير، ثمّ مطابقةُ الألوانِ على ما بقي.
// مطابقةُ HDR بالفاصلةِ العائمةِ أغلى مرحلة؛ على دقّةٍ كاملةٍ وستّين إطاراً كانت ١٧ ثانيةً لمقطعِ
// أربعِ ثوانٍ، وبعدَ الإنقاصِ أوّلاً صارت جزءاً منها — وخادمُ Render أبطأُ من الحاسوبِ بكثير.
async function transcode(src, out, hdr, fps) {
  const pre = fps > 30.5 ? 'fps=30,' : '';
  // خيطٌ واحدٌ للفكِّ والفلترِ والترميز — ليس تفصيلاً: ffmpeg يفتحُ خيطاً لكلِّ نواةٍ يراها ولكلٍّ
  // ذاكرتُه، وخادمُ Render يُري عشراتِ أنويةِ المضيفِ مع أنّ حصّتَنا ٥١٢ ميغا. فيديو 1080p من
  // ١٤ ثانيةً قيسَ ٤٧٩ ميغا بستّ عشرةَ نواة ← انهارَ الخادمُ كلُّه (٢٣ أيلول)، وبخيطٍ واحدٍ ١٥٣.
  // والسرعةُ لا تخسرُ شيئاً هناك: حصّةُ المعالجِ أصلاً جزءٌ من نواة.
  const run = (vf) => ff(['-threads', '1', '-y', '-i', src, '-t', '180', '-vf', vf, '-fpsmax', '30',
    '-threads', '1', '-filter_threads', '1',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
    // سقفٌ للقفزات: الجودةُ الثابتةُ (crf) كانت تعطي مشهداً متحرّكاً ٤–٥ ميغابت فيعلقُ على نتِّ
    // الجوّال. ١٦٠٠ كيلوبت يكفي ٧٢٠ على شاشةِ الهاتف، وإطارٌ مفتاحيٌّ كلَّ ثانيتين يسرّعُ البدءَ والقفز.
    '-maxrate', '1600k', '-bufsize', '3200k', '-g', '60', '-keyint_min', '30',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', out]);
  if (!hdr) return run(`${pre}${SCALE}`);
  try {
    return await run(`${pre}${SCALE},${TONEMAP}`);
  } catch (e) {
    // بعضُ نسخِ ffmpeg بلا zscale — ألوانٌ أبهتُ خيرٌ من فيديو لا يُعالَج
    if (!/zscale|tonemap/i.test(e.message)) throw e;
    console.warn('⚠️ معالجة فيديو: لا zscale، تحويلٌ بلا مطابقةِ ألوان');
    return run(`${pre}${SCALE}`);
  }
}

// غلافٌ صغيرٌ بجانبِ الكبير: بطاقةُ القطعةِ بالشبكةِ عرضُها ١٣٠–٢٠٠ بكسل، وكانت تنزّلُ غلافَ
// ٧٢٠ JPEG (٣٠–٨٠ كيلوبايت) — على نتِّ الجوّال هذا ما يؤخّرُ ظهورَ الشبكةِ ثوانيَ. ‎WebP بعرضِ ٤٨٠
// يكفي شاشاتِ الكثافةِ العالية بربعِ الحجم. الكبيرُ يبقى للريلز وصفحةِ القطعة.
export const SMALL_POSTER = 'poster-s.webp'; // اسمٌ جديد: طلباتُ الاسمِ الأوّلِ قبلَ اكتمالِه حُفِظَ «غيرُ موجود» فيها بالحافّة
const smallPosterPath = (poster) => poster.replace(/poster\.jpg$/, SMALL_POSTER);
async function smallPoster(src, out) {
  await ff(['-threads', '1', '-y', '-i', src, '-vf', "scale='min(480,iw)':-2", '-c:v', 'libwebp', '-quality', '72', '-frames:v', '1', out]);
}

/** المعالجةُ المحلّيّةُ كلُّها (ملفٌّ ← ملفّان) — منفصلةٌ لتُختبَرَ بلا R2 ولا قاعدة */
export async function transcodeLocal(src, out, poster) {
  const probe = await ff(['-i', src], { allowFail: true });   // بلا مخرجٍ يطبعُ الوصفَ ويخرج
  const hdr = /arib-std-b67|smpte2084/.test(probe);
  const fps = Number((probe.match(/([\d.]+) fps/) || [])[1]) || 30;
  await transcode(src, out, hdr, fps);
  // الغلافُ من الناتجِ لا من الأصل: مدوَّرٌ ومطابَقُ الألوانِ كما سيُرى
  await ff(['-threads', '1', '-y', '-ss', '0.3', '-i', out, '-frames:v', '1', '-q:v', '4', poster]);
  await smallPoster(poster, smallPosterPath(poster));
  return { hdr };
}

async function processJob({ id, src_key: srcKey }) {
  const tmp = (n) => path.join(os.tmpdir(), `bz-${id}-${n}`);
  const src = tmp('src'), out = tmp('720.mp4'), poster = tmp('poster.jpg');
  // نبضة كلّ دقيقة: "لسّا شغّالة عليه" — فلا يظنّها أحدٌ عالقة وهي تُعالَج
  const pulse = setInterval(() => {
    query("UPDATE media_jobs SET updated_at = now() WHERE id = $1 AND status = 'processing'", [id]).catch(() => {});
  }, 60 * 1000);
  current = id;
  try {
    const res = await fetch(signedGet(srcKey));
    if (!res.ok) throw new Error(`تنزيل الأصل ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(src));

    const { hdr } = await transcodeLocal(src, out, poster);

    await putObject(videoKey(id, '720.mp4'), fs.readFileSync(out), 'video/mp4');
    await putObject(videoKey(id, 'poster.jpg'), fs.readFileSync(poster), 'image/jpeg');
    await putObject(videoKey(id, SMALL_POSTER), fs.readFileSync(smallPosterPath(poster)), 'image/webp');
    await deleteObject(srcKey).catch(() => {});
    await query("UPDATE media_jobs SET status = 'done', error = NULL, updated_at = now() WHERE id = $1", [id]);
    console.log(`✓ فيديو ${id} جاهز${hdr ? ' (HDR ← SDR)' : ''} — ${(fs.statSync(out).size / 1e6).toFixed(1)}MB`);
  } catch (e) {
    // AND processing: إذا رجّعناه للطابور وقت الإيقاف (stopVideos) ما نكتب فوقه خطأ
    if (!stopping) await query("UPDATE media_jobs SET status = 'error', error = $2, updated_at = now() WHERE id = $1 AND status = 'processing'", [id, String(e.message).slice(0, 300)]);
    console.error(`⚠️ فيديو ${id}:`, e.message);
  } finally {
    clearInterval(pulse);
    current = null;
    for (const f of [src, out, poster, smallPosterPath(poster)]) fs.rm(f, { force: true }, () => {});
  }
}

/**
 * الفيديوهاتُ الأقدمُ من الغلافِ الصغير (وما نُقلَ من كلاوديناري) تُكمَّلُ مرّةً واحدة: نقرأُ
 * قائمةَ المحرّك، وكلُّ فيديو إلهُ poster.jpg وما إلهُ الصغيرُ يُصنَعُ له من الكبير. مفاتيحُ
 * جديدةٌ فقط — لا يُلمَسُ ملفٌّ موجود. والتكرارُ آمن: ما اكتملَ يُتخطّى.
 */
let postersBusy = false;
export async function backfillSmallPosters({ limit = 500 } = {}) {
  if (postersBusy || stopping) return 0;
  postersBusy = true;
  let made = 0;
  try {
    const keys = new Set(await listKeys('v/'));
    const todo = [...keys]
      .filter((k) => /^v\/[a-f0-9]{32}\/poster\.jpg$/.test(k) && !keys.has(k.replace(/poster\.jpg$/, SMALL_POSTER)))
      .slice(0, limit);
    for (const key of todo) {
      if (stopping) break;
      const tag = crypto.randomBytes(6).toString('hex');
      const src = path.join(os.tmpdir(), `bz-p-${tag}-poster.jpg`), out = smallPosterPath(src);
      try {
        const res = await fetch(publicUrl(key));
        if (!res.ok) throw new Error(`${res.status}`);
        fs.writeFileSync(src, Buffer.from(await res.arrayBuffer()));
        await smallPoster(src, out);
        await putObject(key.replace(/poster\.jpg$/, SMALL_POSTER), fs.readFileSync(out), 'image/webp');
        made++;
      } catch (e) {
        console.warn(`⚠️ غلاف صغير ${key}:`, e.message);
      } finally {
        for (const f of [src, out]) fs.rm(f, { force: true }, () => {});
      }
    }
    if (made) console.log(`✓ أغلفة صغيرة: ${made} من ${todo.length}`);
  } catch (e) {
    console.error('⚠️ إكمال الأغلفة الصغيرة:', e.message);
  } finally {
    postersBusy = false;
  }
  return made;
}

/** يحجز أقدم فيديو بالانتظار — نسختان لا تأخذان نفس الفيديو أبداً */
async function claimNext() {
  const r = await query(
    `UPDATE media_jobs SET status = 'processing', updated_at = now()
      WHERE id = (SELECT id FROM media_jobs WHERE status = 'queued'
                   ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id, src_key`
  );
  return r.rows[0] || null;
}

/** يعالج كلّ ما بالانتظار، واحداً واحداً. استدعاؤه وهو شغّال لا يفعل شيئاً */
export async function drainVideos() {
  if (busy || stopping) return;
  busy = true;
  try {
    let job;
    while (!stopping && (job = await claimNext())) await processJob(job);
  } catch (e) {
    console.error('⚠️ طابور الفيديو:', e.message);
  } finally {
    busy = false;
  }
}

/**
 * مهمّةٌ توقّفَ نبضُها (صاحبُها ماتَ بنشرٍ أو بنفادِ ذاكرة) تعودُ للطابور مرّةً واحدة.
 * والي رجعت مرّة وماتت ثانيةً هي نفسُها الي بتُسقطُ المعالِج — تُترَكُ خطأً كي لا تُسقطَه للأبد.
 */
export async function recoverStaleVideos() {
  const stale = "status = 'processing' AND updated_at < now() - interval '3 minutes'";
  await query(`UPDATE media_jobs SET status = 'error', error = 'أوقفَت المعالِجَ مرّتين — لم تُستأنَف', updated_at = now()
               WHERE ${stale} AND error = 'resumed'`);
  const r = await query(`UPDATE media_jobs SET status = 'queued', error = 'resumed', updated_at = now()
                         WHERE ${stale} RETURNING id`);
  if (r.rowCount) console.log(`↻ استئنافُ ${r.rowCount} فيديو انقطعت معالجته`);
}

/** إيقاف نظيف (SIGTERM وقت النشر): ما في فيديو جديد، والحالي يرجع للطابور فوراً لنسخة ثانية */
export async function stopVideos() {
  stopping = true;
  if (current) {
    await query("UPDATE media_jobs SET status = 'queued', updated_at = now() WHERE id = $1 AND status = 'processing'", [current]).catch(() => {});
  }
}

/**
 * رسالةٌ صوتيّةٌ ← MP3: إنستغرام لا تقبلُ webm (تسجيلُ كروم)، فكان كلاوديناري يحوّلُها عند التسليم.
 * ثانيةٌ أو اثنتان لمقطعِ صوت — فتجري بالطلبِ نفسِه لا بالطابور (لا تنتظرُ خلفَ فيديو طويل).
 */
export async function audioToMp3(srcKey, outKey) {
  const id = crypto.randomBytes(8).toString('hex');
  const src = path.join(os.tmpdir(), `bz-a-${id}-src`), out = path.join(os.tmpdir(), `bz-a-${id}.mp3`);
  try {
    const res = await fetch(signedGet(srcKey));
    if (!res.ok) throw new Error(`تنزيل الصوت ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(src));
    await ff(['-y', '-i', src, '-vn', '-t', '300', '-c:a', 'libmp3lame', '-b:a', '96k', '-ac', '1', out]);
    await putObject(outKey, fs.readFileSync(out), 'audio/mpeg');
    await deleteObject(srcKey).catch(() => {});
  } finally {
    for (const f of [src, out]) fs.rm(f, { force: true }, () => {});
  }
}

/** يُسجِّلُ المهمّةَ ويبدؤُها. مكرّرُ الطلبِ لا يُكرّرُ المعالجة (المعرّفُ مفتاحٌ أساسيّ). */
export async function enqueueVideo(id, srcKey, userId) {
  const r = await query(
    `INSERT INTO media_jobs (id, src_key, user_id) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO NOTHING RETURNING id`,
    [id, srcKey, String(userId || '')]
  );
  // العامل المنفصل بيلتقطه خلال ثوانٍ. إذا ما في عامل حيّ — نعالجه هون مثل قبل
  if (r.rowCount && !(await workerAlive())) drainVideos();
}

export async function jobStatus(id) {
  const r = await query('SELECT status, error FROM media_jobs WHERE id = $1', [id]);
  return r.rows[0] || null;
}
