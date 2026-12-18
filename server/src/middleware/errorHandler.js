import { reportError } from '../instrument.js';

// معالج أخطاء مركزي: يخفي التفاصيل الحساسة عن المستخدم ويسجّلها داخلياً فقط.
export function notFound(req, res) {
  res.status(404).json({ error: 'المسار غير موجود.' });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  // نعيد رسالة عامة آمنة للمستخدم
  const status = err.status || 500;
  // نسجّل الخطأ الكامل في السجلات الداخلية فقط (أخطاء الزبون 4xx بسطر واحد بلا تفاصيل)
  if (status >= 500) console.error('[ERROR]', err);
  else console.warn(`[${status}]`, req.method, req.originalUrl, err.message);
  if (status >= 500) reportError(err, req); // لـ Sentry (إن كان مفعّلاً)
  const message =
    status === 500 ? 'حدث خطأ في الخادم. حاول لاحقاً.' : err.message || 'حدث خطأ.';

  res.status(status).json({ error: message });
}
