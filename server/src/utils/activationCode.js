// أكوادُ تفعيلِ الاشتراك — توليدُها وصرفُها.
//
// كانت ستّةَ أرقامٍ من Math.random، وكان صرفُها خطوتين (قراءةٌ ثمّ تعليمٌ بـ«مُستخدَم»)،
// فطلبانِ بنفسِ اللحظةِ يصرفانِ الكودَ الواحدَ مرّتين، ولا تاريخَ انتهاءٍ لها.
// صارت: ثمانيةُ حروفٍ وأرقامٍ من مولّدٍ آمن (حوالي تريليون احتمال)، وصرفٌ بخطوةٍ ذرّيّةٍ
// واحدةٍ لا ينجحُ إلّا لطلبٍ واحد، وصلاحيّةٌ محدودة. الأكوادُ القديمةُ (ستّةُ أرقام) تبقى صالحة.
import crypto from 'crypto';
import { query } from '../config/db.js';

// بلا الحروفِ الملتبسة (O/0 وI/1) — الكودُ يُقرأُ ويُكتَبُ باليد
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_TTL_DAYS = 180;

export function genActivationCode(len = 8) {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return s;
}

/** كودٌ جديدٌ غيرُ مكرّرٍ محفوظٌ بالقاعدة */
export async function createActivationCode(plan) {
  for (let tries = 0; tries < 5; tries++) {
    const code = genActivationCode();
    const r = await query(
      'INSERT INTO activation_codes (code, plan) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code',
      [code, plan]
    );
    if (r.rows[0]) return code;
  }
  throw new Error('تعذّر توليد كود فريد');
}

/**
 * يصرفُ الكودَ لمستخدمٍ بخطوةٍ واحدة: ينجحُ لطلبٍ واحدٍ فقط مهما تزامنت الطلبات.
 * @returns {{ id, plan } | { error: 'invalid'|'used'|'expired' }}
 */
export async function claimActivationCode(code, userId) {
  const r = await query(
    `UPDATE activation_codes SET used = true, used_by = $2, used_at = now()
      WHERE code = $1 AND used = false AND created_at > now() - ($3 || ' days')::interval
      RETURNING id, plan`,
    [code, userId, String(CODE_TTL_DAYS)]
  );
  if (r.rows[0]) return r.rows[0];
  const s = await query('SELECT used FROM activation_codes WHERE code = $1', [code]);
  if (!s.rows[0]) return { error: 'invalid' };
  return { error: s.rows[0].used ? 'used' : 'expired' };
}

/** إرجاعُ كودٍ صُرِفَ ثمّ فشلَ تفعيلُ الاشتراكِ بعده — كي لا يضيعَ على صاحبِه */
export async function releaseActivationCode(id) {
  await query('UPDATE activation_codes SET used = false, used_by = NULL, used_at = NULL WHERE id = $1', [id]).catch(() => {});
}

export const CODE_ERRORS = {
  invalid: 'كود التفعيل غير صحيح.',
  used: 'هذا الكود مُستخدَم مسبقاً.',
  expired: 'انتهت صلاحية هذا الكود. اطلب كود جديد.',
};
