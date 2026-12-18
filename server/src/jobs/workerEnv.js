// يُحمَّل أوّل شيء بالعامل: العامل يحتاج اتصالات قليلة بالقاعدة (مهمّة وحدة كلّ مرّة) —
// ٥ بدل ٢٠ كي لا يحجز من حصّة اتصالات Neon على الفاضي.
process.env.PG_POOL_MAX = process.env.WORKER_PG_POOL_MAX || process.env.PG_POOL_MAX_WORKER || '5';
process.env.BZ_ROLE = 'worker';
