import { useEffect, useRef } from 'react';
import { API_BASE } from '../api/client.js';

// إشارةُ «وصلت رسالة» لحظيّاً من الخادم (‎/instagram/live — text/event-stream).
// ‏fetch بالبثّ لا EventSource: الأخيرُ لا يحملُ ترويسةَ Authorization، والتطبيقُ المثبّتُ على
// الآيفون يعتمدُها (الكوكي لا تبقى بين جلساته). الإشارةُ وحدَها تمرُّ هنا، والجلبُ بطلبِ الشاشةِ
// المعتاد. ويُقطَعُ الاتّصالُ حين يغيبُ التطبيقُ عن الشاشة ويعودُ فورَ ظهورِه.
// ‏onSignal(convId) — ‏onState(connected:boolean) اختياريّ، لتبطئةِ السؤالِ الاحتياطيّ وهو متّصل.
export default function useIgLive(onSignal, onState) {
  const cb = useRef(onSignal);
  const st = useRef(onState);
  cb.current = onSignal;
  st.current = onState;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof fetch === 'undefined' || typeof TextDecoder === 'undefined') return undefined;
    let stop = false;
    let ctrl = null;
    let retry = null;
    let fails = 0;

    const connect = async () => {
      if (stop || document.hidden) return;
      ctrl = new AbortController();
      let token = null;
      try { token = localStorage.getItem('bz_auth_token'); } catch { /* */ }
      try {
        const res = await fetch(`${API_BASE}/instagram/live`, {
          credentials: 'include',
          headers: { accept: 'text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          signal: ctrl.signal,
          cache: 'no-store',
        });
        if (!res.ok || !res.body) throw new Error(String(res.status));
        fails = 0;
        st.current?.(true);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
            if (!data) continue;
            try { cb.current?.(JSON.parse(data).conv || ''); } catch { /* سطرٌ مكسور */ }
          }
        }
      } catch {
        if (stop) return;
        fails += 1;
      }
      st.current?.(false);
      if (stop || document.hidden) return;
      // إعادةُ الاتّصال: فوراً بعد إغلاقٍ طبيعيّ، وتتباعدُ مع الأخطاءِ المتتالية حتّى ٣٠ ثانية
      retry = setTimeout(connect, fails ? Math.min(30000, 1500 * 2 ** (fails - 1)) : 300);
    };

    const onVis = () => {
      if (document.hidden) { try { ctrl?.abort(); } catch { /* */ } clearTimeout(retry); }
      else { clearTimeout(retry); fails = 0; connect(); }
    };
    connect();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      stop = true;
      clearTimeout(retry);
      document.removeEventListener('visibilitychange', onVis);
      try { ctrl?.abort(); } catch { /* */ }
    };
  }, []);
}
