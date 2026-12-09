// Dream API: password-protected dream journal, speech-to-text, scene writing with Claude, and film rendering scene by scene (G-Dream, our own model, or the LTX-2.5 Space; Kaggle GPU runner as the fallback engine). Keys stay in the Worker.

import Anthropic from '@anthropic-ai/sdk';
import { SYSTEM, DREAM_SCHEMA } from './prompt.mjs';
import { pushRunner, runnerStatus, gpuQuota, hasKaggle } from './kaggle.mjs';
import { renderScene, hasSpace, sceneSeconds, SCENE_SIZE } from './space.mjs';
import { renderGdream, hasGdream, GDREAM_SECONDS, GDREAM_SIZE } from './gdream.mjs';

const MODEL = 'claude-opus-5-5';
const STT_MODELS = ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite'];
const GEMINI = 'https://generativelanguage.googleapis.com';
const ORIGINS = [/^https:\/\/([a-z0-9-]+\.)?gzowo\.fun$/, /^https:\/\/[a-z0-9-]+\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const RUNNER_ALIVE_MS = 150000;
const CHECK_GAP_MS = 45000;
const QUEUE_LIMIT_MS = 45 * 60000;
const RUN_LIMIT_MS = 4 * 3600000;
const MAX_AUDIO = 15 * 1024 * 1024;
const MAX_VIDEO = 24 * 1024 * 1024;
const MAX_POSTER = 400 * 1024;
const MAX_SCENES = 6;
const LOCK_MS = 300000;
const ON_KAGGLE = `media LIKE '%"engine":"kaggle"%'`;
const ON_LOOP = `(media IS NULL OR media NOT LIKE '%"engine":"kaggle"%')`;

const loopEngines = (env) => [hasGdream(env) && 'gdream', hasSpace(env) && 'space'].filter(Boolean);
function startMedia(env, want) {
  const list = loopEngines(env);
  if (!list.length) return JSON.stringify({ engine: 'kaggle' });
  return JSON.stringify({ engine: list.includes(want) ? want : list[0], done: 0 });
}

const SCHEMA_SQL = [
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, created INTEGER, seen INTEGER)',
  'CREATE TABLE IF NOT EXISTS tries (ip TEXT NOT NULL, day TEXT NOT NULL, n INTEGER DEFAULT 0, PRIMARY KEY (ip, day))',
  "CREATE TABLE IF NOT EXISTS dreams (id TEXT PRIMARY KEY, created INTEGER, text TEXT, title TEXT, scenes TEXT, status TEXT, stage TEXT, stage_at INTEGER, attempts INTEGER DEFAULT 0, error TEXT, media TEXT)",
];
let ready = null;
function init(env) {
  if (!ready) ready = env.DB.batch(SCHEMA_SQL.map((q) => env.DB.prepare(q))).catch((e) => { ready = null; throw e; });
  return ready;
}

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const rand = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));
const day = () => new Date().toISOString().slice(0, 10);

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

async function metaGet(env, k) {
  const r = await env.DB.prepare('SELECT v FROM meta WHERE k = ?').bind(k).first();
  return r ? r.v : null;
}
async function metaAll(env) {
  const r = await env.DB.prepare('SELECT k, v FROM meta').all();
  return Object.fromEntries((r.results || []).map((x) => [x.k, x.v]));
}
const metaSet = (env, k, v) => env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind(k, String(v)).run();
async function claimSlot(env, k, now, gap) {
  const r = await env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2 WHERE CAST(meta.v AS INTEGER) < ?3').bind(k, String(now), now - gap).run();
  return Boolean(r.meta && r.meta.changes);
}

const bearer = (req) => (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();

async function userOk(req, env) {
  const t = bearer(req);
  if (!t) return false;
  const h = await sha(t);
  const r = await env.DB.prepare('SELECT token_hash FROM sessions WHERE token_hash = ?').bind(h).first();
  return Boolean(r);
}
async function runnerOk(req, env) {
  const t = bearer(req);
  if (!t) return false;
  return (await sha(t)) === (await metaGet(env, 'runner_hash'));
}

async function tooManyTries(req, env) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const r = await env.DB.prepare('INSERT INTO tries (ip, day, n) VALUES (?1, ?2, 1) ON CONFLICT(ip, day) DO UPDATE SET n = n + 1 RETURNING n').bind(ip, day()).first();
  return (r ? r.n : 1) > 25;
}
async function newSession(env) {
  const token = rand(32);
  const now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (token_hash, created, seen) VALUES (?, ?, ?)').bind(await sha(token), now, now).run();
  return token;
}
async function passHash(env, password) {
  let salt = await metaGet(env, 'pw_salt');
  if (!salt) { salt = rand(16); await metaSet(env, 'pw_salt', salt); }
  return sha(`${salt}:${password}`);
}

async function claim(req, env) {
  const p = await req.json().catch(() => ({}));
  const password = String(p.password || '');
  if (password.length < 6) return fail(req, 'Hasło musi mieć co najmniej 6 znaków.');
  if (await metaGet(env, 'pw_hash')) return fail(req, 'Hasło jest już ustawione.', 409, 'claimed');
  await metaSet(env, 'pw_hash', await passHash(env, password));
  return json(req, { token: await newSession(env) });
}
async function login(req, env) {
  if (await tooManyTries(req, env)) return fail(req, 'Za dużo prób. Spróbuj jutro.', 429);
  const p = await req.json().catch(() => ({}));
  const want = await metaGet(env, 'pw_hash');
  if (!want) return fail(req, 'Najpierw ustaw hasło.', 409, 'unclaimed');
  if ((await passHash(env, String(p.password || ''))) !== want) return fail(req, 'Złe hasło.', 401);
  return json(req, { token: await newSession(env) });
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
async function transcribe(req, env) {
  const keys = keysOf(env, 'GEMINI');
  if (!keys.length) return fail(req, 'Transkrypcja jest wyłączona (brak klucza na serwerze).', 503, 'nokey');
  const mime = (req.headers.get('content-type') || 'audio/webm').split(';')[0].trim();
  if (!/^audio\/[a-z0-9.+-]+$/.test(mime)) return fail(req, 'To nie jest nagranie audio.');
  const buf = await req.arrayBuffer();
  if (buf.byteLength < 800) return fail(req, 'Nagranie jest puste.');
  if (buf.byteLength > MAX_AUDIO) return fail(req, 'Nagranie jest za długie.', 413);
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
          .slice(0, 6);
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

async function runnerInfo(env) {
  const m = await metaAll(env);
  const now = Date.now();
  return {
    alive: now - Number(m.runner_seen || 0) < RUNNER_ALIVE_MS,
    stage: m.runner_stage || null,
    kaggle: m.runner_kaggle || null,
    pushedAt: Number(m.runner_pushed || 0) || null,
    waiting: (await env.DB.prepare("SELECT COUNT(*) AS n FROM dreams WHERE status = 'queued'").first()).n,
  };
}

async function ensureRunner(env) {
  if (!hasKaggle(env)) return;
  const busy = await env.DB.prepare(`SELECT COUNT(*) AS n FROM dreams WHERE status IN ('queued', 'running') AND ${ON_KAGGLE}`).first();
  if (!busy.n) return;
  const now = Date.now();
  const m = await metaAll(env);
  if (now - Number(m.runner_seen || 0) < RUNNER_ALIVE_MS) return;
  if (!(await claimSlot(env, 'runner_checked', now, CHECK_GAP_MS))) return;
  const st = m.runner_pushed ? await runnerStatus(env) : 'NONE';
  await metaSet(env, 'runner_kaggle', st);
  const age = now - Number(m.runner_pushed || 0);
  const waiting = st === 'QUEUED' || st === 'UNKNOWN' || st === 'NEW_SCRIPT' || st === 'CANCEL_REQUESTED';
  if ((waiting && age < QUEUE_LIMIT_MS) || (st === 'RUNNING' && age < RUN_LIMIT_MS)) return;
  await env.DB.prepare(`UPDATE dreams SET status = 'failed', error = 'Generowanie przerwało się dwa razy z rzędu.' WHERE status = 'running' AND attempts >= 2 AND ${ON_KAGGLE}`).run();
  await env.DB.prepare(`UPDATE dreams SET status = 'queued', stage = 'queued', stage_at = ? WHERE status = 'running' AND ${ON_KAGGLE}`).bind(now).run();
  const streak = Number(m.push_streak || 0);
  if (streak >= 3) {
    await env.DB.prepare(`UPDATE dreams SET status = 'failed', error = 'Kaggle nie daje teraz karty graficznej. Spróbuj później.' WHERE status = 'queued' AND ${ON_KAGGLE}`).run();
    await metaSet(env, 'push_streak', 0);
    return;
  }
  const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM dreams WHERE status = 'queued' AND ${ON_KAGGLE}`).first();
  if (!left.n) return;
  const token = rand(24);
  await pushRunner(env, token);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind('runner_hash', await sha(token)),
    env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind('runner_pushed', String(now)),
    env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind('runner_kaggle', 'QUEUED'),
    env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind('runner_stage', 'gpu'),
    env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind('push_streak', String(streak + 1)),
  ]);
}

async function advance(env, id) {
  const now = Date.now();
  const row = await env.DB.prepare(`UPDATE dreams SET status = 'running', stage_at = ?1 WHERE id = ?2 AND (status = 'queued' OR (status = 'running' AND stage_at < ?3)) AND ${ON_LOOP} RETURNING *`).bind(now, id, now - LOCK_MS).first();
  if (!row) return 4;
  const scenes = JSON.parse(row.scenes || '[]');
  const info = row.media ? JSON.parse(row.media) : { engine: 'space', done: 0 };
  const ours = info.engine === 'gdream';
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
    const film = ours ? await renderGdream(env, scenes[i]) : await renderScene(env, scenes[i].prompt, scenes[i].seconds);
    if (film.byteLength > MAX_VIDEO) throw Object.assign(new Error('scene too big'), { code: 'space' });
    await env.MEDIA.put(`video/${id}/${i}`, film);
    if (!ours && Date.now() - (Number(await metaGet(env, 'space_day')) || 0) > 86400000) await metaSet(env, 'space_day', now);
    info.done = i + 1;
    info.bytes = (info.bytes || 0) + film.byteLength;
    if (info.done < scenes.length) {
      await env.DB.prepare("UPDATE dreams SET status = 'queued', stage = ?, stage_at = ?, attempts = 0, media = ? WHERE id = ?").bind(label(i + 2), Date.now(), JSON.stringify(info), id).run();
      return 0;
    }
    const size = ours ? GDREAM_SIZE : SCENE_SIZE;
    const seconds = ours ? scenes.length * GDREAM_SECONDS : scenes.reduce((a, x) => a + sceneSeconds(x.seconds), 0);
    const done = { engine: ours ? 'gdream' : 'space', n: scenes.length, seconds, width: size[0], height: size[1], bytes: info.bytes, took: Math.round((Date.now() - row.created) / 1000) };
    await env.DB.prepare("UPDATE dreams SET status = 'ready', stage = 'ready', stage_at = ?, error = NULL, media = ? WHERE id = ?").bind(Date.now(), JSON.stringify(done), id).run();
    return 0;
  } catch (e) {
    console.log('advance', id, e.message);
    if (e.code === 'offline') {
      await env.DB.prepare("UPDATE dreams SET status = 'failed', error = 'G-Dream jest wyłączony. Włącz go albo wybierz inny model i spróbuj ponownie.', stage_at = ? WHERE id = ?").bind(Date.now(), id).run();
      return 0;
    }
    if (e.code === 'quota') {
      if (hasKaggle(env)) {
        await env.DB.prepare("UPDATE dreams SET status = 'queued', stage = 'queued', stage_at = ?, attempts = 0, media = ? WHERE id = ?").bind(Date.now(), JSON.stringify({ engine: 'kaggle' }), id).run();
        await ensureRunner(env).catch((x) => console.log('ensureRunner', x.message));
        return 8;
      }
      const reset = e.retryIn ? Date.now() + e.retryIn * 1000 : (Number(await metaGet(env, 'space_day')) || 0) + 86700000;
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

async function advanceQueue(env) {
  if (!loopEngines(env).length) return;
  const until = Date.now() + 240000;
  while (Date.now() < until) {
    const next = await env.DB.prepare(`SELECT id FROM dreams WHERE status = 'queued' AND ${ON_LOOP} ORDER BY created LIMIT 1`).first();
    if (!next) return;
    if ((await advance(env, next.id)) > 10) return;
  }
}

async function advanceDream(req, env, ctx, id) {
  const wait = loopEngines(env).length ? await advance(env, id) : 8;
  const row = await env.DB.prepare('SELECT * FROM dreams WHERE id = ?').bind(id).first();
  if (!row) return fail(req, 'Nie ma takiego snu.', 404);
  return json(req, { dream: publicDream(row, false), wait });
}

async function createDream(req, env, ctx) {
  const p = await req.json().catch(() => ({}));
  const text = String(p.text || '').trim().slice(0, 6000);
  if (text.length < 12) return fail(req, 'Opisz sen trochę dłużej.');
  const since = Date.now() - 86400000;
  const made = await env.DB.prepare('SELECT COUNT(*) AS n FROM dreams WHERE created > ?').bind(since).first();
  if (made.n >= Number(env.DAILY_DREAMS || 40)) return fail(req, 'Limit snów na dziś wyczerpany.', 429, 'limit');
  let plan;
  try {
    plan = await director(env, text);
  } catch (e) {
    return fail(req, e.code ? e.message : 'Nie udało się rozpisać snu na sceny. Spróbuj jeszcze raz.', e.code === 'nokey' ? 503 : 502, e.code || 'ai');
  }
  const id = rand(8);
  const now = Date.now();
  await env.DB.prepare("INSERT INTO dreams (id, created, text, title, scenes, status, stage, stage_at, media) VALUES (?, ?, ?, ?, ?, 'queued', 'queued', ?, ?)").bind(id, now, text, plan.title, JSON.stringify(plan.scenes), now, startMedia(env, String(p.engine || ''))).run();
  ctx.waitUntil(ensureRunner(env).catch((e) => console.log('ensureRunner', e.message)));
  const row = await env.DB.prepare('SELECT * FROM dreams WHERE id = ?').bind(id).first();
  return json(req, { dream: publicDream(row, true) });
}

async function listDreams(req, env, ctx) {
  const r = await env.DB.prepare('SELECT * FROM dreams ORDER BY created DESC LIMIT 200').all();
  const dreams = (r.results || []).map((x) => publicDream(x, false));
  const pending = dreams.some((d) => d.status === 'queued' || d.status === 'running');
  if (pending) ctx.waitUntil(ensureRunner(env).catch((e) => console.log('ensureRunner', e.message)));
  return json(req, { dreams, runner: pending ? await runnerInfo(env) : null });
}

async function getDream(req, env, ctx, id) {
  const row = await env.DB.prepare('SELECT * FROM dreams WHERE id = ?').bind(id).first();
  if (!row) return fail(req, 'Nie ma takiego snu.', 404);
  const pending = row.status === 'queued' || row.status === 'running';
  if (pending) ctx.waitUntil(ensureRunner(env).catch((e) => console.log('ensureRunner', e.message)));
  return json(req, { dream: publicDream(row, true), runner: pending ? await runnerInfo(env) : null });
}

async function deleteDream(req, env, id) {
  const keys = [`poster/${id}`];
  for (let i = 0; i < MAX_SCENES; i++) keys.push(`video/${id}/${i}`);
  await Promise.all(keys.map((k) => env.MEDIA.delete(k)));
  await env.DB.prepare('DELETE FROM dreams WHERE id = ?').bind(id).run();
  return json(req, { ok: true });
}

async function retryDream(req, env, ctx, id) {
  const now = Date.now();
  const p = await req.json().catch(() => ({}));
  const old = await env.DB.prepare("SELECT media FROM dreams WHERE id = ? AND status = 'failed'").bind(id).first();
  const was = old && old.media ? JSON.parse(old.media).engine : '';
  await env.DB.prepare("UPDATE dreams SET status = 'queued', stage = 'queued', stage_at = ?, attempts = 0, error = NULL, media = ? WHERE id = ? AND status = 'failed'").bind(now, startMedia(env, String(p.engine || was || '')), id).run();
  await metaSet(env, 'push_streak', 0);
  ctx.waitUntil(ensureRunner(env).catch((e) => console.log('ensureRunner', e.message)));
  return getDream(req, env, ctx, id);
}

async function media(req, env, key) {
  const obj = await env.MEDIA.get(key, { type: 'stream' });
  if (!obj) return fail(req, 'Brak pliku.', 404);
  return new Response(obj, { headers: { 'content-type': key.startsWith('video/') ? 'video/mp4' : 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable', ...cors(req) } });
}

async function savePoster(req, env, id) {
  const buf = await req.arrayBuffer();
  if (buf.byteLength < 200 || buf.byteLength > MAX_POSTER) return fail(req, 'Zły rozmiar klatki.', 413);
  const row = await env.DB.prepare("SELECT media FROM dreams WHERE id = ? AND status = 'ready'").bind(id).first();
  if (!row) return fail(req, 'Nie ma takiego snu.', 404);
  await env.MEDIA.put(`poster/${id}`, buf);
  const info = { ...JSON.parse(row.media || '{}'), poster: true };
  await env.DB.prepare('UPDATE dreams SET media = ? WHERE id = ?').bind(JSON.stringify(info), id).run();
  return json(req, { ok: true });
}

async function runnerNext(req, env) {
  const now = Date.now();
  const p = await req.json().catch(() => ({}));
  await env.DB.batch([
    env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind('runner_seen', String(now)),
    env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind('runner_stage', String(p.stage || 'ready').slice(0, 40)),
    env.DB.prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind('push_streak', '0'),
  ]);
  if (p.peek) return json(req, { job: null });
  const row = await env.DB.prepare(`UPDATE dreams SET status = 'running', stage = 'start', stage_at = ?1, attempts = attempts + 1 WHERE id = (SELECT id FROM dreams WHERE status = 'queued' AND ${ON_KAGGLE} ORDER BY created LIMIT 1) RETURNING id, scenes`).bind(now).first();
  if (!row) return json(req, { job: null });
  return json(req, { job: { id: row.id, scenes: JSON.parse(row.scenes || '[]') } });
}

async function runnerProgress(req, env) {
  const now = Date.now();
  const p = await req.json().catch(() => ({}));
  const stage = String(p.stage || '').slice(0, 40);
  await metaSet(env, 'runner_seen', now);
  if (p.id) await env.DB.prepare("UPDATE dreams SET stage = ?, stage_at = ? WHERE id = ? AND status = 'running'").bind(stage, now, String(p.id)).run();
  else await metaSet(env, 'runner_stage', stage);
  return json(req, { ok: true });
}

async function runnerMedia(req, env, id, key) {
  const len = Number(req.headers.get('content-length') || 0);
  if (!len || len > MAX_VIDEO) return fail(req, 'bad size', 413);
  const row = await env.DB.prepare("SELECT id FROM dreams WHERE id = ? AND status = 'running'").bind(id).first();
  if (!row) return fail(req, 'no such running dream', 404);
  await env.MEDIA.put(key, await req.arrayBuffer());
  await metaSet(env, 'runner_seen', Date.now());
  return json(req, { ok: true });
}

async function runnerDone(req, env) {
  const p = await req.json().catch(() => ({}));
  const id = String(p.id || '');
  const now = Date.now();
  if (p.error) {
    await env.DB.prepare("UPDATE dreams SET status = 'failed', error = ?, stage_at = ? WHERE id = ?").bind(String(p.error).slice(0, 300), now, id).run();
  } else {
    const info = { engine: 'kaggle', n: Math.min(MAX_SCENES, Math.max(1, Number(p.scenes) || 1)), poster: Boolean(p.poster), seconds: Number(p.seconds) || 0, width: Number(p.width) || 0, height: Number(p.height) || 0, bytes: Number(p.bytes) || 0, took: Number(p.took) || 0 };
    await env.DB.prepare("UPDATE dreams SET status = 'ready', stage = 'ready', stage_at = ?, error = NULL, media = ? WHERE id = ?").bind(now, JSON.stringify(info), id).run();
  }
  await metaSet(env, 'runner_seen', now);
  return json(req, { ok: true });
}

async function runnerBye(req, env) {
  await metaSet(env, 'runner_seen', 0);
  await metaSet(env, 'runner_stage', 'off');
  return json(req, { ok: true });
}

async function route(req, env, ctx) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  if (m === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (!path.startsWith('/api/')) return fail(req, 'not found', 404);
  await init(env);

  if (path === '/api/state' && m === 'GET') return json(req, { claimed: Boolean(await metaGet(env, 'pw_hash')), authed: await userOk(req, env), engines: loopEngines(env) });
  if (path === '/api/claim' && m === 'POST') return claim(req, env);
  if (path === '/api/login' && m === 'POST') return login(req, env);

  if (path.startsWith('/api/runner/')) {
    if (!(await runnerOk(req, env))) return fail(req, 'runner token', 401);
    if (path === '/api/runner/next' && m === 'POST') return runnerNext(req, env);
    if (path === '/api/runner/progress' && m === 'POST') return runnerProgress(req, env);
    if (path === '/api/runner/done' && m === 'POST') return runnerDone(req, env);
    if (path === '/api/runner/bye' && m === 'POST') return runnerBye(req, env);
    const rm = path.match(/^\/api\/runner\/media\/([a-f0-9]{16})\/(?:video\/([0-5])|poster)$/);
    if (rm && m === 'PUT') return runnerMedia(req, env, rm[1], rm[2] ? `video/${rm[1]}/${rm[2]}` : `poster/${rm[1]}`);
    return fail(req, 'not found', 404);
  }

  if (!(await userOk(req, env))) return fail(req, 'Zaloguj się.', 401, 'auth');
  if (path === '/api/transcribe' && m === 'POST') return transcribe(req, env);
  if (path === '/api/dreams' && m === 'POST') return createDream(req, env, ctx);
  if (path === '/api/dreams' && m === 'GET') return listDreams(req, env, ctx);
  if (path === '/api/quota' && m === 'GET') return json(req, { gpu: hasKaggle(env) ? await gpuQuota(env) : null });
  const dm = path.match(/^\/api\/dreams\/([a-f0-9]{16})(\/retry|\/advance)?$/);
  if (dm && m === 'GET' && !dm[2]) return getDream(req, env, ctx, dm[1]);
  if (dm && m === 'DELETE' && !dm[2]) return deleteDream(req, env, dm[1]);
  if (dm && m === 'POST' && dm[2] === '/retry') return retryDream(req, env, ctx, dm[1]);
  if (dm && m === 'POST' && dm[2] === '/advance') return advanceDream(req, env, ctx, dm[1]);
  const mm = path.match(/^\/api\/media\/([a-f0-9]{16})\/(?:video\/([0-5])|poster)$/);
  if (mm && m === 'GET') return media(req, env, mm[2] ? `video/${mm[1]}/${mm[2]}` : `poster/${mm[1]}`);
  if (mm && m === 'PUT' && !mm[2]) return savePoster(req, env, mm[1]);
  return fail(req, 'not found', 404);
}

export default {
  async fetch(req, env, ctx) {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      console.log('error', e.stack || e.message);
      return fail(req, 'Coś poszło nie tak po stronie serwera.', 500);
    }
  },
  async scheduled(event, env, ctx) {
    await init(env);
    ctx.waitUntil(ensureRunner(env).catch((e) => console.log('ensureRunner', e.message)));
    ctx.waitUntil(advanceQueue(env).catch((e) => console.log('advanceQueue', e.message)));
  },
};
