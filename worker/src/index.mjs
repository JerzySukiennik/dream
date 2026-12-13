// Dream API: one anonymous dream journal per browser, speech-to-text, scene writing with Claude, storage of the scenes the browser renders with G-Dream, the G-Dream model files, and on a local copy the LTX-2.5 Space as a second engine. Keys stay in the Worker.

import Anthropic from '@anthropic-ai/sdk';
import { SYSTEM, DREAM_SCHEMA } from './prompt.mjs';
import { renderScene, hasSpace, sceneSeconds, SCENE_SIZE } from './space.mjs';

const MODEL = 'claude-opus-5-5';
const STT_MODELS = ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite'];
const GEMINI = 'https://generativelanguage.googleapis.com';
const ORIGINS = [/^https:\/\/([a-z0-9-]+\.)?gzowo\.fun$/, /^https:\/\/[a-z0-9-]+\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const MAX_AUDIO = 15 * 1024 * 1024;
const MAX_VIDEO = 24 * 1024 * 1024;
const MAX_CLIP = 3 * 1024 * 1024;
const MAX_POSTER = 400 * 1024;
const MAX_SCENES = 6;
const LOCK_MS = 300000;
const GDREAM_SIZE = [448, 128];
const GDREAM_SECONDS = 4;
const ON_SPACE = `media LIKE '%"engine":"space"%'`;

const SCHEMA_SQL = [
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, created INTEGER)',
  'CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, created INTEGER, seen INTEGER, user TEXT)',
  'CREATE TABLE IF NOT EXISTS counters (k TEXT NOT NULL, day TEXT NOT NULL, n INTEGER DEFAULT 0, PRIMARY KEY (k, day))',
  'CREATE TABLE IF NOT EXISTS dreams (id TEXT PRIMARY KEY, created INTEGER, user TEXT, text TEXT, title TEXT, scenes TEXT, status TEXT, stage TEXT, stage_at INTEGER, attempts INTEGER DEFAULT 0, error TEXT, media TEXT)',
];
const MIGRATIONS = ['ALTER TABLE sessions ADD COLUMN user TEXT', 'ALTER TABLE dreams ADD COLUMN user TEXT'];
let ready = null;
function init(env) {
  if (!ready) {
    ready = (async () => {
      await env.DB.batch(SCHEMA_SQL.map((q) => env.DB.prepare(q)));
      for (const q of MIGRATIONS) await env.DB.prepare(q).run().catch(() => {});
      await env.DB.prepare('CREATE INDEX IF NOT EXISTS dreams_by_user ON dreams (user, created)').run();
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const rand = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));
const day = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const ipOf = (req) => req.headers.get('cf-connecting-ip') || 'local';

function limits(env) {
  const n = (v, d) => Math.max(0, Number(v ?? d) || 0);
  return { user: n(env.USER_DREAMS, 6), ip: n(env.IP_DREAMS, 12), all: n(env.DAILY_DREAMS, 80), users: n(env.IP_USERS, 20), stt: n(env.USER_STT, 40) };
}

function cors(req) {
  const o = req.headers.get('origin') || '';
  return {
    'access-control-allow-origin': ORIGINS.some((r) => r.test(o)) ? o : 'https://dream.gzowo.fun',
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
}
const json = (req, obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors(req) } });
const fail = (req, error, status = 400, code) => json(req, { error, code }, status);

async function count(env, k) {
  const r = await env.DB.prepare('SELECT n FROM counters WHERE k = ? AND day = ?').bind(k, day()).first();
  return r ? r.n : 0;
}
const bumpQuery = (env, k) => env.DB.prepare('INSERT INTO counters (k, day, n) VALUES (?1, ?2, 1) ON CONFLICT(k, day) DO UPDATE SET n = n + 1').bind(k, day());

const bearer = (req) => (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();

async function userOf(req, env) {
  const t = bearer(req);
  if (!t) return null;
  const r = await env.DB.prepare('SELECT user FROM sessions WHERE token_hash = ?').bind(await sha(t)).first();
  return r && r.user ? r.user : null;
}

async function hello(req, env) {
  const ip = ipOf(req);
  if ((await count(env, `users:${ip}`)) >= limits(env).users) return fail(req, 'Za dużo nowych dzienników z tej sieci na dziś. Spróbuj jutro.', 429, 'limit');
  const id = rand(8);
  const token = rand(32);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users (id, created) VALUES (?, ?)').bind(id, now),
    env.DB.prepare('INSERT INTO sessions (token_hash, created, seen, user) VALUES (?, ?, ?, ?)').bind(await sha(token), now, now, id),
    bumpQuery(env, `users:${ip}`),
    env.DB.prepare('DELETE FROM counters WHERE day < ?').bind(day(-2)),
  ]);
  return json(req, { token });
}

function keysOf(env, name) {
  return String(env[`${name}_API_KEYS`] || env[`${name}_API_KEY`] || '').split(',').map((k) => k.trim()).filter(Boolean);
}

async function geminiCall(key, url, init) {
  return fetch(url, { ...init, headers: { 'x-goog-api-key': key, ...(init.headers || {}) } });
}
async function transcribeWith(key, buf, mime) {
  const start = await geminiCall(key, `${GEMINI}/upload/v1beta/files`, {
    method: 'POST',
    headers: { 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'start', 'x-goog-upload-header-content-length': String(buf.byteLength), 'x-goog-upload-header-content-type': mime, 'content-type': 'application/json' },
    body: JSON.stringify({ file: { display_name: 'dream' } }),
  });
  if (!start.ok) return { status: start.status, body: await start.text() };
  const up = await fetch(start.headers.get('x-goog-upload-url'), {
    method: 'POST',
    headers: { 'content-length': String(buf.byteLength), 'x-goog-upload-offset': '0', 'x-goog-upload-command': 'upload, finalize' },
    body: buf,
  });
  if (!up.ok) return { status: up.status, body: await up.text() };
  const file = (await up.json()).file;
  let out = { status: 500, body: '' };
  try {
    for (const model of STT_MODELS) {
      const res = await geminiCall(key, `${GEMINI}/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [
            { text: 'Transcribe this recording of a person describing a dream. Return only the spoken words, in the language spoken, with normal punctuation. No commentary. If nothing is said, return an empty string.' },
            { file_data: { mime_type: file.mimeType, file_uri: file.uri } },
          ] }],
          generationConfig: { temperature: 0 },
        }),
      });
      if (res.ok) {
        const d = await res.json();
        const text = ((d.candidates || [])[0]?.content?.parts || []).map((x) => x.text || '').join('').trim();
        out = { status: 200, text };
        break;
      }
      out = { status: res.status, body: await res.text() };
      if (res.status < 500) break;
    }
  } finally {
    await geminiCall(key, `${GEMINI}/v1beta/${file.name}`, { method: 'DELETE' }).catch(() => {});
  }
  return out;
}
async function transcribe(req, env, user) {
  const keys = keysOf(env, 'GEMINI');
  if (!keys.length) return fail(req, 'Transkrypcja jest wyłączona (brak klucza na serwerze).', 503, 'nokey');
  if ((await count(env, `stt:${user}`)) >= limits(env).stt) return fail(req, 'Na dziś to już wszystkie nagrania. Możesz wpisać sen.', 429, 'limit');
  const mime = (req.headers.get('content-type') || 'audio/webm').split(';')[0].trim();
  if (!/^audio\/[a-z0-9.+-]+$/.test(mime)) return fail(req, 'To nie jest nagranie audio.');
  const buf = await req.arrayBuffer();
  if (buf.byteLength < 800) return fail(req, 'Nagranie jest puste.');
  if (buf.byteLength > MAX_AUDIO) return fail(req, 'Nagranie jest za długie.', 413);
  await bumpQuery(env, `stt:${user}`).run();
  let last = { status: 500, body: '' };
  for (let round = 0; round < 2; round++) {
    for (const key of keys) {
      last = await transcribeWith(key, buf, mime);
      if (last.status === 200) return json(req, { text: last.text });
      const keyTrouble = [401, 403, 429].includes(last.status) || (last.status === 400 && /API.?key/i.test(last.body || ''));
      if (!keyTrouble && last.status < 500) return fail(req, 'Nie udało się przepisać nagrania.', 502);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return fail(req, 'Transkrypcja chwilowo nie działa. Spróbuj za moment albo wpisz sen.', 502);
}

async function director(env, text) {
  const keys = keysOf(env, 'ANTHROPIC');
  if (!keys.length) throw Object.assign(new Error('Brak klucza Claude na serwerze.'), { code: 'nokey' });
  let last;
  for (let round = 0; round < 2; round++) {
    for (const key of keys) {
      const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 90000 });
      try {
        const res = await client.beta.messages.create({
          model: MODEL,
          max_tokens: 8000,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: `The dream, as told:\n\n${text}` }],
          output_config: { effort: 'low', format: { type: 'json_schema', schema: DREAM_SCHEMA } },
        });
        if (res.stop_reason === 'refusal') throw Object.assign(new Error('Tego snu nie da się zamienić w film. Opisz go inaczej.'), { code: 'refused' });
        if (res.stop_reason === 'max_tokens') throw Object.assign(new Error('Sen wyszedł za długi. Skróć opis.'), { code: 'too_big' });
        const plan = JSON.parse(res.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
        const scenes = (plan.scenes || [])
          .map((s) => ({ prompt: String(s.prompt || '').trim().slice(0, 1400), caption: String(s.caption || '').trim().slice(0, 240), seconds: Math.min(8, Math.max(4, Math.round(Number(s.seconds) || 5))) }))
          .filter((s) => s.prompt.length > 20)
          .slice(0, MAX_SCENES);
        if (!scenes.length) throw Object.assign(new Error('Z tego opisu nie wyszła żadna scena. Dopisz, co widziałeś.'), { code: 'empty' });
        return { title: String(plan.title || 'Sen').trim().slice(0, 60), scenes };
      } catch (e) {
        last = e;
        if (e.code) throw e;
        if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError || e instanceof Anthropic.RateLimitError) continue;
        if (e instanceof Anthropic.APIError && e.status >= 500) continue;
        if (e instanceof SyntaxError) throw Object.assign(new Error('Plan snu wyszedł pomieszany. Spróbuj jeszcze raz.'), { code: 'parse' });
        throw e;
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw last || new Error('Claude nie odpowiada.');
}

function publicDream(r, full) {
  const d = {
    id: r.id,
    created: r.created,
    title: r.title,
    status: r.status,
    stage: r.stage,
    stageAt: r.stage_at,
    error: r.error || null,
    media: r.media ? JSON.parse(r.media) : null,
    sceneCount: r.scenes ? JSON.parse(r.scenes).length : 0,
  };
  if (full) { d.text = r.text; d.scenes = JSON.parse(r.scenes || '[]'); }
  return d;
}

const engines = (env) => ['gdream', ...(hasSpace(env) ? ['space'] : [])];
function startMedia(env, want) {
  return JSON.stringify({ engine: engines(env).includes(want) ? want : 'gdream', done: 0 });
}
const owned = (env, id, user) => env.DB.prepare('SELECT * FROM dreams WHERE id = ? AND user = ?').bind(id, user).first();

async function advance(env, id) {
  const now = Date.now();
  const row = await env.DB.prepare(`UPDATE dreams SET status = 'running', stage_at = ?1 WHERE id = ?2 AND (status = 'queued' OR (status = 'running' AND stage_at < ?3)) AND ${ON_SPACE} RETURNING *`).bind(now, id, now - LOCK_MS).first();
  if (!row) return 4;
  const scenes = JSON.parse(row.scenes || '[]');
  const info = JSON.parse(row.media);
  const i = info.done || 0;
  const label = (k) => `scene:${Math.min(k, scenes.length)}/${scenes.length}`;
  if (info.until > now) {
    await env.DB.prepare("UPDATE dreams SET status = 'queued' WHERE id = ?").bind(id).run();
    return Math.min(600, Math.ceil((info.until - now) / 1000));
  }
  delete info.until;
  delete info.exact;
  await env.DB.prepare('UPDATE dreams SET stage = ? WHERE id = ?').bind(label(i + 1), id).run();
  try {
    const film = await renderScene(env, scenes[i].prompt, scenes[i].seconds);
    if (film.byteLength > MAX_VIDEO) throw Object.assign(new Error('scene too big'), { code: 'space' });
    await env.MEDIA.put(`video/${id}/${i}`, film);
    if (Date.now() - (Number((await env.DB.prepare("SELECT v FROM meta WHERE k = 'space_day'").first())?.v) || 0) > 86400000) {
      await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('space_day', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1").bind(String(now)).run();
    }
    info.done = i + 1;
    info.bytes = (info.bytes || 0) + film.byteLength;
    if (info.done < scenes.length) {
      await env.DB.prepare("UPDATE dreams SET status = 'queued', stage = ?, stage_at = ?, attempts = 0, media = ? WHERE id = ?").bind(label(i + 2), Date.now(), JSON.stringify(info), id).run();
      return 0;
    }
    const done = { engine: 'space', n: scenes.length, seconds: scenes.reduce((a, x) => a + sceneSeconds(x.seconds), 0), width: SCENE_SIZE[0], height: SCENE_SIZE[1], bytes: info.bytes, took: Math.round((Date.now() - row.created) / 1000) };
    await env.DB.prepare("UPDATE dreams SET status = 'ready', stage = 'ready', stage_at = ?, error = NULL, media = ? WHERE id = ?").bind(Date.now(), JSON.stringify(done), id).run();
    return 0;
  } catch (e) {
    console.log('advance', id, e.message);
    if (e.code === 'quota') {
      const day0 = Number((await env.DB.prepare("SELECT v FROM meta WHERE k = 'space_day'").first())?.v) || 0;
      const reset = e.retryIn ? Date.now() + e.retryIn * 1000 : day0 + 86700000;
      info.exact = reset > Date.now();
      info.until = info.exact ? reset : Date.now() + 1800000;
      await env.DB.prepare("UPDATE dreams SET status = 'queued', stage = 'limit', stage_at = ?, media = ? WHERE id = ?").bind(Date.now(), JSON.stringify(info), id).run();
      return 600;
    }
    if (row.attempts >= 2) {
      await env.DB.prepare("UPDATE dreams SET status = 'failed', error = 'Generowanie się nie udało.', stage_at = ? WHERE id = ?").bind(Date.now(), id).run();
      return 0;
    }
    await env.DB.prepare("UPDATE dreams SET status = 'queued', stage_at = ?, attempts = attempts + 1 WHERE id = ?").bind(Date.now(), id).run();
    return 6;
  }
}

async function advanceDream(req, env, user, id) {
  if (!(await owned(env, id, user))) return fail(req, 'Nie ma takiego snu.', 404);
  const wait = await advance(env, id);
  const row = await env.DB.prepare('SELECT * FROM dreams WHERE id = ?').bind(id).first();
  return json(req, { dream: publicDream(row, false), wait });
}

async function createDream(req, env, user) {
  const p = await req.json().catch(() => ({}));
  const text = String(p.text || '').trim().slice(0, 6000);
  if (text.length < 12) return fail(req, 'Opisz sen trochę dłużej.');
  const ip = ipOf(req);
  const lim = limits(env);
  const [u, i, all] = await Promise.all([count(env, `dreams:${user}`), count(env, `dreams-ip:${ip}`), count(env, 'dreams-all')]);
  if (u >= lim.user || i >= lim.ip) return fail(req, 'Na dziś to już wszystkie sny. Jutro możesz opowiedzieć kolejne.', 429, 'limit');
  if (all >= lim.all) return fail(req, 'Dream ma na dziś dość snów. Wróć jutro.', 429, 'limit');
  let plan;
  try {
    plan = await director(env, text);
  } catch (e) {
    return fail(req, e.code ? e.message : 'Nie udało się rozpisać snu na sceny. Spróbuj jeszcze raz.', e.code === 'nokey' ? 503 : 502, e.code || 'ai');
  }
  const id = rand(8);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO dreams (id, created, user, text, title, scenes, status, stage, stage_at, media) VALUES (?, ?, ?, ?, ?, ?, 'queued', 'queued', ?, ?)").bind(id, now, user, text, plan.title, JSON.stringify(plan.scenes), now, startMedia(env, String(p.engine || ''))),
    bumpQuery(env, `dreams:${user}`),
    bumpQuery(env, `dreams-ip:${ip}`),
    bumpQuery(env, 'dreams-all'),
  ]);
  const row = await env.DB.prepare('SELECT * FROM dreams WHERE id = ?').bind(id).first();
  return json(req, { dream: publicDream(row, true) });
}

async function listDreams(req, env, user) {
  const r = await env.DB.prepare('SELECT * FROM dreams WHERE user = ? ORDER BY created DESC LIMIT 200').bind(user).all();
  return json(req, { dreams: (r.results || []).map((x) => publicDream(x, false)) });
}

async function getDream(req, env, user, id) {
  const row = await owned(env, id, user);
  if (!row) return fail(req, 'Nie ma takiego snu.', 404);
  return json(req, { dream: publicDream(row, true) });
}

async function deleteDream(req, env, user, id) {
  if (!(await owned(env, id, user))) return fail(req, 'Nie ma takiego snu.', 404);
  const keys = [`poster/${id}`];
  for (let i = 0; i < MAX_SCENES; i++) keys.push(`video/${id}/${i}`);
  await Promise.all(keys.map((k) => env.MEDIA.delete(k)));
  await env.DB.prepare('DELETE FROM dreams WHERE id = ?').bind(id).run();
  return json(req, { ok: true });
}

async function retryDream(req, env, user, id) {
  const row = await owned(env, id, user);
  if (!row || row.status !== 'failed') return fail(req, 'Nie ma takiego snu.', 404);
  const p = await req.json().catch(() => ({}));
  const was = row.media ? JSON.parse(row.media) : {};
  const want = String(p.engine || was.engine || '');
  const media = want === was.engine && want === 'gdream' ? JSON.stringify({ engine: 'gdream', done: was.done || 0, bytes: was.bytes || 0 }) : startMedia(env, want);
  await env.DB.prepare("UPDATE dreams SET status = 'queued', stage = 'queued', stage_at = ?, attempts = 0, error = NULL, media = ? WHERE id = ?").bind(Date.now(), media, id).run();
  return getDream(req, env, user, id);
}

async function saveScene(req, env, user, id, i) {
  const row = await owned(env, id, user);
  if (!row) return fail(req, 'Nie ma takiego snu.', 404);
  const info = row.media ? JSON.parse(row.media) : {};
  const n = JSON.parse(row.scenes || '[]').length;
  if (info.engine !== 'gdream' || (row.status !== 'queued' && row.status !== 'running')) return fail(req, 'Ten sen nie czeka na sceny.', 409);
  const done = info.done || 0;
  if (i < done) return json(req, { dream: publicDream(row, false) });
  if (i !== done || i >= n) return fail(req, 'Zła kolejność scen.', 409);
  const len = Number(req.headers.get('content-length') || 0);
  if (len > MAX_CLIP) return fail(req, 'Scena jest za duża.', 413);
  const buf = await req.arrayBuffer();
  if (buf.byteLength < 1000 || buf.byteLength > MAX_CLIP) return fail(req, 'Zły rozmiar sceny.', 413);
  if (new TextDecoder().decode(new Uint8Array(buf, 4, 4)) !== 'ftyp') return fail(req, 'To nie jest film MP4.', 415);
  await env.MEDIA.put(`video/${id}/${i}`, buf);
  const now = Date.now();
  const bytes = (info.bytes || 0) + buf.byteLength;
  if (i + 1 < n) {
    const next = { engine: 'gdream', done: i + 1, bytes };
    await env.DB.prepare("UPDATE dreams SET status = 'running', stage = ?, stage_at = ?, media = ? WHERE id = ?").bind(`scene:${i + 2}/${n}`, now, JSON.stringify(next), id).run();
  } else {
    const fin = { engine: 'gdream', n, seconds: n * GDREAM_SECONDS, width: GDREAM_SIZE[0], height: GDREAM_SIZE[1], bytes, took: Math.round((now - row.created) / 1000) };
    await env.DB.prepare("UPDATE dreams SET status = 'ready', stage = 'ready', stage_at = ?, error = NULL, media = ? WHERE id = ?").bind(now, JSON.stringify(fin), id).run();
  }
  return json(req, { dream: publicDream(await env.DB.prepare('SELECT * FROM dreams WHERE id = ?').bind(id).first(), false) });
}

async function failDream(req, env, user, id) {
  const row = await owned(env, id, user);
  if (!row) return fail(req, 'Nie ma takiego snu.', 404);
  const p = await req.json().catch(() => ({}));
  const info = row.media ? JSON.parse(row.media) : {};
  if (info.engine !== 'gdream' || (row.status !== 'queued' && row.status !== 'running')) return json(req, { dream: publicDream(row, false) });
  const error = String(p.error || 'Generowanie się nie udało.').replace(/\s+/g, ' ').slice(0, 200);
  await env.DB.prepare("UPDATE dreams SET status = 'failed', error = ?, stage_at = ? WHERE id = ?").bind(error, Date.now(), id).run();
  return getDream(req, env, user, id);
}

async function media(req, env, user, id, key) {
  if (!(await owned(env, id, user))) return fail(req, 'Brak pliku.', 404);
  const obj = await env.MEDIA.get(key, { type: 'stream' });
  if (!obj) return fail(req, 'Brak pliku.', 404);
  return new Response(obj, { headers: { 'content-type': key.startsWith('video/') ? 'video/mp4' : 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable', ...cors(req) } });
}

async function savePoster(req, env, user, id) {
  const row = await owned(env, id, user);
  if (!row || row.status !== 'ready') return fail(req, 'Nie ma takiego snu.', 404);
  const buf = await req.arrayBuffer();
  if (buf.byteLength < 200 || buf.byteLength > MAX_POSTER) return fail(req, 'Zły rozmiar klatki.', 413);
  await env.MEDIA.put(`poster/${id}`, buf);
  const info = { ...JSON.parse(row.media || '{}'), poster: true };
  await env.DB.prepare('UPDATE dreams SET media = ? WHERE id = ?').bind(JSON.stringify(info), id).run();
  return json(req, { ok: true });
}

async function model(req, env, path) {
  if (path === '/api/model/meta.json') {
    const meta = await env.MEDIA.get('model/meta.json');
    if (!meta) return fail(req, 'Model nie jest wgrany.', 404);
    return new Response(meta, { headers: { 'content-type': 'application/json', 'cache-control': 'no-cache', ...cors(req) } });
  }
  const m = path.match(/^\/api\/model\/([\w.-]+)\/([\w.-]+)$/);
  if (!m) return fail(req, 'not found', 404);
  const obj = await env.MEDIA.getWithMetadata(`model/${m[1]}/${m[2]}`, { type: 'stream' });
  if (!obj.value) return fail(req, 'not found', 404);
  const headers = { 'content-type': m[2].endsWith('.json') ? 'application/json' : 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable', ...cors(req) };
  if (obj.metadata && obj.metadata.size) headers['content-length'] = String(obj.metadata.size);
  return new Response(obj.value, { headers });
}

async function route(req, env) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  if (m === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (!path.startsWith('/api/')) return fail(req, 'not found', 404);
  if (path.startsWith('/api/model/') && m === 'GET') return model(req, env, path);
  await init(env);

  if (path === '/api/hello' && m === 'POST') return hello(req, env);
  const user = await userOf(req, env);
  if (path === '/api/state' && m === 'GET') return json(req, { authed: Boolean(user), engines: engines(env) });
  if (!user) return fail(req, 'Brak dziennika w tej przeglądarce.', 401, 'auth');

  if (path === '/api/transcribe' && m === 'POST') return transcribe(req, env, user);
  if (path === '/api/dreams' && m === 'POST') return createDream(req, env, user);
  if (path === '/api/dreams' && m === 'GET') return listDreams(req, env, user);
  const dm = path.match(/^\/api\/dreams\/([a-f0-9]{16})(?:\/(retry|advance|fail|scene\/([0-5])))?$/);
  if (dm) {
    const [, id, act, scene] = dm;
    if (!act && m === 'GET') return getDream(req, env, user, id);
    if (!act && m === 'DELETE') return deleteDream(req, env, user, id);
    if (act === 'retry' && m === 'POST') return retryDream(req, env, user, id);
    if (act === 'advance' && m === 'POST') return advanceDream(req, env, user, id);
    if (act === 'fail' && m === 'POST') return failDream(req, env, user, id);
    if (scene !== undefined && m === 'PUT') return saveScene(req, env, user, id, Number(scene));
  }
  const mm = path.match(/^\/api\/media\/([a-f0-9]{16})\/(?:video\/([0-5])|poster)$/);
  if (mm && m === 'GET') return media(req, env, user, mm[1], mm[2] ? `video/${mm[1]}/${mm[2]}` : `poster/${mm[1]}`);
  if (mm && m === 'PUT' && !mm[2]) return savePoster(req, env, user, mm[1]);
  return fail(req, 'not found', 404);
}

export default {
  async fetch(req, env) {
    try {
      return await route(req, env);
    } catch (e) {
      console.log('error', e.stack || e.message);
      return fail(req, 'Coś poszło nie tak po stronie serwera.', 500);
    }
  },
};
