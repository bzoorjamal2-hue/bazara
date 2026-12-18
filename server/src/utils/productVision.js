// «منتجٌ من صورة»: التاجرةُ ترفعُ صورةَ القطعةِ فقط، والذكاءُ يقترحُ الاسمَ والوصفَ
// والفئةَ والألوان. كانت إضافةُ عشرِ قطعٍ تأخذُ ساعةً من الكتابةِ على الجوال —
// وأكثرُ ما يُتعِبُ ليسَ التصويرَ بل إيجادُ اسمٍ ووصفٍ لكلِّ قطعة.
//
// الاقتراحُ يعبّئُ النموذجَ ولا يحفظُ شيئاً: التاجرةُ تراجعُ وتعدّلُ ثمّ تحفظُ بنفسِها.

import { imageBlock } from './mediaUnderstand.js';

const MAX_DATA_URL = 6 * 1024 * 1024; // صورةٌ مضغوطةٌ من الجوال لا تتجاوزُ هذا

// نقرأُ فقط من مخزنِ صورِنا أو كلاوديناري — لا نجعلُ الخادمَ يجلبُ أيَّ رابطٍ يُرسَل إليه.
function allowedHost(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const hosts = new Set(['media.bazarastore.site', 'res.cloudinary.com']);
  try {
    const base = process.env.MEDIA_PUBLIC_BASE;
    if (base) hosts.add(new URL(base).host);
  } catch { /* تجاهل */ }
  return hosts.has(u.host);
}

export async function loadImage(imageUrl) {
  const s = String(imageUrl || '');
  const m = s.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (m) {
    if (s.length > MAX_DATA_URL) throw Object.assign(new Error('too large'), { status: 413 });
    return { base64: m[2], mime: m[1] };
  }
  if (!allowedHost(s)) throw Object.assign(new Error('bad url'), { status: 400 });
  return imageBlock(s);
}

const SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'اسم قصير للقطعة (٢-٥ كلمات)' },
    description: { type: 'string', description: 'وصف جذّاب من جملتين أو ثلاث' },
    category: { type: 'string', description: 'مفتاح الفئة من القائمة حرفياً' },
    colors: { type: 'array', items: { type: 'string' }, description: 'الألوان الظاهرة بالعربي' },
  },
  required: ['name', 'description', 'category', 'colors'],
};

function systemPrompt(categories, lang) {
  const ar = lang !== 'en';
  return `أنتِ مساعدةٌ لتاجرةِ أزياءٍ فلسطينيّة تضيفُ قطعةً لمتجرِها على منصّة بازارا.
انظري للصورة واقترحي بيانات القطعة ${ar ? 'بالعربيّة الفصحى البسيطة' : 'in English'}:
- name: اسمٌ قصيرٌ واضحٌ كما تكتبُه التاجرات (مثل: «فستان تطريز طويل»، «جاكيت جوخ قصير»). بلا اسمِ ماركة وبلا مبالغة.
- description: جملتان أو ثلاث تصفُ القصّةَ والخامةَ الظاهرةَ والتفاصيلَ (أكمام، تطريز، أزرار…) ومناسبةَ اللبس. لا تخترعي مقاساتٍ أو أسعاراً أو خامةً لا تُرى.
- category: اختاري مفتاحاً واحداً حرفياً من هذه القائمة فقط (المفتاح قبل «=»):
${categories.map((c) => `${c.value} = ${c.label}`).join('\n')}
- colors: الألوانُ الظاهرةُ للقطعةِ نفسِها (لا الخلفيّة)، كلمةٌ عربيّةٌ لكلِّ لون (أسود، كحلي، بيج، خمري…). ثلاثةٌ كحدٍّ أقصى.`;
}

async function viaClaude(img, system) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: process.env.VISION_MODEL || process.env.ASSISTANT_MODEL || 'claude-haiku-4-5-20251001',
        max_tokens: 600,
        system,
        tools: [{ name: 'fill', description: 'تعبئة بيانات القطعة من صورتها.', input_schema: SCHEMA }],
        tool_choice: { type: 'tool', name: 'fill' },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: img.mime, data: img.base64 } },
            { type: 'text', text: 'هاي صورة القطعة. عبّي بياناتها.' },
          ],
        }],
      }),
    });
    if (!r.ok) throw new Error(`claude ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    const data = await r.json();
    const tool = Array.isArray(data.content) ? data.content.find((b) => b.type === 'tool_use') : null;
    return tool?.input || {};
  } finally { clearTimeout(timer); }
}

async function viaGemini(img, system) {
  const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mime, data: img.base64 } }, { text: 'هاي صورة القطعة. عبّي بياناتها.' }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 600, responseMimeType: 'application/json', responseSchema: SCHEMA },
      }),
    });
    if (!r.ok) throw new Error(`gemini ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    const data = await r.json();
    return JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
  } finally { clearTimeout(timer); }
}

export const visionEnabled = () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.GEMINI_API_KEY);

// categories: [{ value, label }] — الفئاتُ التي تراها التاجرةُ بنموذجِها
export async function describeProduct({ imageUrl, categories, lang }) {
  const cats = (Array.isArray(categories) ? categories : [])
    .filter((c) => c && typeof c.value === 'string' && typeof c.label === 'string')
    .slice(0, 80)
    .map((c) => ({ value: c.value.slice(0, 60), label: c.label.slice(0, 60).replace(/\s+/g, ' ') }));
  const img = await loadImage(imageUrl);
  const system = systemPrompt(cats, lang);
  let out;
  if (process.env.ANTHROPIC_API_KEY) {
    try { out = await viaClaude(img, system); } catch (e) {
      if (!process.env.GEMINI_API_KEY) throw e;
      console.warn('⚠️ منتج من صورة: Claude فشل، نجرّب جيميني —', e.message);
    }
  }
  if (!out) out = await viaGemini(img, system);

  const valid = new Set(cats.map((c) => c.value));
  const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  return {
    name: str(out.name, 80),
    description: str(out.description, 500),
    category: valid.has(out.category) ? out.category : '',
    colors: (Array.isArray(out.colors) ? out.colors : []).map((c) => str(c, 20)).filter(Boolean).slice(0, 3),
  };
}
