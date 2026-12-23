// 小易五笔86版介绍页 · Cloudflare Worker 浏览计数
// 存储：Cloudflare D1（免费档 10 万次写入/天，强一致，不会像 KV 那样并发丢计数）
// 接口：
//   GET  /api/views  -> { views, today }
//   POST /api/views  -> { views, today, counted }  按 IP+UA+日期去重，同一访客每天只计一次
//   GET  /health     -> { ok: true }
//
// 部署步骤见同目录 wrangler.toml 注释；部署后把 Worker 地址填入 index.html 的 VIEW_COUNTER_API。

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || 'https://xymini.github.io')
      .split(',').map(s => s.trim()).filter(Boolean);
    const allowOrigin = allowed.includes('*') ? '*' : (allowed.includes(origin) ? origin : '');
    const cors = {
      'Access-Control-Allow-Origin': allowOrigin || 'null',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
      'Cache-Control': 'no-store',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!allowOrigin) return new Response('Forbidden', { status: 403, headers: cors });

    const path = new URL(request.url).pathname;
    if (path === '/' || path === '/health') return json({ ok: true }, cors);
    if (path !== '/api/views') return new Response('Not Found', { status: 404, headers: cors });
    if (request.method !== 'GET' && request.method !== 'POST')
      return new Response('Method Not Allowed', { status: 405, headers: cors });

    const db = env.DB;
    await ensureSchema(db);
    const day = chinaDay(0);

    if (request.method === 'GET') {
      const row = await db.prepare("SELECT value FROM counters WHERE name = 'views'").first();
      const uv = await db.prepare('SELECT COUNT(*) AS n FROM daily_visits WHERE day = ?').bind(day).first();
      return json({ views: row?.value ?? 0, today: uv?.n ?? 0 }, cors);
    }

    // POST：按 SHA-256(日期|IP|UA|盐) 去重，只存哈希不存原始 IP
    const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
    const ua = request.headers.get('user-agent') || '';
    const key = await sha256(`${day}|${ip}|${ua}|${env.SALT || 'xymini-counter-v1'}`);
    const ins = await db.prepare('INSERT OR IGNORE INTO daily_visits (visit_key, day) VALUES (?, ?)')
      .bind(key, day).run();
    const counted = (ins.meta?.changes ?? 0) > 0;
    if (counted) {
      await db.prepare(`INSERT INTO counters (name, value) VALUES ('views', 1)
        ON CONFLICT(name) DO UPDATE SET value = value + 1`).run();
    }

    const row = await db.prepare("SELECT value FROM counters WHERE name = 'views'").first();
    const uv = await db.prepare('SELECT COUNT(*) AS n FROM daily_visits WHERE day = ?').bind(day).first();

    // 约 1% 请求顺手清理 30 天前的去重记录，避免表无限增长
    if (Math.random() < 0.01) {
      await db.prepare('DELETE FROM daily_visits WHERE day < ?').bind(chinaDay(-30)).run();
    }
    return json({ views: row?.value ?? 0, today: uv?.n ?? 0, counted }, cors);
  }
};

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0)'),
    db.prepare('CREATE TABLE IF NOT EXISTS daily_visits (visit_key TEXT PRIMARY KEY, day TEXT NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_daily_visits_day ON daily_visits(day)'),
  ]);
  schemaReady = true;
}

function chinaDay(offsetDays = 0) {
  return new Date(Date.now() + offsetDays * 86400000 + 8 * 3600000).toISOString().slice(0, 10);
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function json(obj, headers) {
  return new Response(JSON.stringify(obj), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}
