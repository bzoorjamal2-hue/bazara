// كاش لردود الذكاء الاصطناعي — نفس السؤال بنفس المتجر ونفس الكتالوج = نفس الجواب
// من الذاكرة فوراً، بلا دفع توكنات مرّة ثانية.
//
// المفتاح بصمة (sha256) لكلّ ما يُرسَل للنموذج: تعليمات النظام (وفيها الكتالوج كاملاً)
// + المحادثة بعد توحيد المسافات والأحرف. فأيّ تعديل على المنتجات أو الأسعار يغيّر
// البصمة تلقائياً ولا يُرجَع جواب قديم. لا نكاش طلبات الصور أبداً.
import crypto from 'crypto';

const MAX = Math.max(50, Number(process.env.AI_CACHE_MAX) || 800);
const TTL = Math.max(60, Number(process.env.AI_CACHE_MINUTES) * 60 || 6 * 3600) * 1000;
const store = new Map(); // key -> { value, expires }
let hits = 0;
let misses = 0;

const norm = (t) => String(t || '').toLowerCase().replace(/[\u064B-\u0652\u0640]/g, '') // تشكيل وتطويل
  .replace(/[؟?!.,،…]+/g, ' ').replace(/\s+/g, ' ').trim();

export function aiCacheKey(model, system, messages) {
  const convo = messages.map((m) => `${m.role}:${norm(typeof m.content === 'string' ? m.content : JSON.stringify(m.content))}`).join('\n');
  return crypto.createHash('sha256').update(`${model}\n${system}\n${convo}`).digest('hex');
}

export function aiCacheGet(key) {
  const hit = store.get(key);
  if (hit && hit.expires > Date.now()) { hits++; return hit.value; }
  if (hit) store.delete(key);
  misses++;
  return null;
}

export function aiCacheSet(key, value) {
  store.set(key, { value, expires: Date.now() + TTL });
  while (store.size > MAX) store.delete(store.keys().next().value);
}

export const aiCacheStats = () => ({ entries: store.size, hits, misses });
