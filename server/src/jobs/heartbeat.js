// نبضة العامل المنفصل — منفصلة عن المُجدوِل كي يستعملها محرّك الفيديو بلا استيراد دائري.
import os from 'os';
import { query } from '../config/db.js';

// اسم الحاوية — مختلف لكلّ نسخة (حتى لنسختين من نفس الخدمة وقت النشر)
export const HOST = `${process.env.RENDER_SERVICE_NAME ? `${process.env.RENDER_SERVICE_NAME}:` : ""}${os.hostname()}`.slice(0, 80);
export const HEARTBEAT = '__worker';

/** نبضة العامل — "أنا شغّال" */
export async function beat() {
  await query(
    `INSERT INTO job_runs (name, last_run_at, host) VALUES ($1, now(), $2)
     ON CONFLICT (name) DO UPDATE SET last_run_at = now(), host = $2`,
    [HEARTBEAT, HOST]
  ).catch(() => {});
}

/** وقت الإيقاف (نشر جديد): نشيل النبضة فيستلم الخادم الرئيسي فوراً لحدّ ما يقوم العامل الجديد */
export async function clearBeat() {
  await query("UPDATE job_runs SET last_run_at = now() - interval '1 hour' WHERE name = $1 AND host = $2", [HEARTBEAT, HOST]).catch(() => {});
}

let alive = { at: 0, v: false };
export async function workerAlive() {
  if (Date.now() - alive.at < 20_000) return alive.v;
  const r = await query(
    `SELECT last_run_at > now() - interval '90 seconds' AS ok FROM job_runs WHERE name = $1`,
    [HEARTBEAT]
  ).catch(() => null);
  alive = { at: Date.now(), v: Boolean(r?.rows[0]?.ok) };
  return alive.v;
}


/** العامل بيسجّل إذا ناقصه متغيّرات — تبيّن بصفحة الفحص بلا الحاجة لسجلّات Render */
export async function reportConfig(missing) {
  await query(
    `INSERT INTO job_runs (name, last_run_at, host, last_error) VALUES ('__worker_config', now(), $1, $2)
     ON CONFLICT (name) DO UPDATE SET last_run_at = now(), host = $1, last_error = $2`,
    [HOST, missing.length ? missing.join(', ') : null]
  ).catch(() => {});
}
