// Dream API: renders one scene with the public LTX-2.5 Space on Hugging Face (video and sound together) and returns the finished file.

const WIDTH = 1024;
const HEIGHT = 512;
const MAX_SECONDS = 4;

export const SCENE_SIZE = [WIDTH, HEIGHT];
export const hasSpace = (env) => Boolean(env.SPACE_HOST);
export const sceneSeconds = (s) => Math.min(MAX_SECONDS, Math.max(2, Math.round(Number(s) || MAX_SECONDS)));

function fault(message, code, retryIn = 0) {
  return Object.assign(new Error(message), { code, retryIn });
}

function lastEvent(text) {
  let out = null;
  let name = '';
  for (const line of text.split('\n')) {
    if (line.startsWith('event:')) name = line.slice(6).trim();
    else if (line.startsWith('data:') && (name === 'complete' || name === 'error')) out = { name, data: line.slice(5).trim() };
  }
  return out;
}

function retryAfter(text) {
  const m = text.match(/Try again in (\d+):(\d\d):(\d\d)/);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

export async function renderScene(env, prompt, seconds) {
  const host = String(env.SPACE_HOST).replace(/\/+$/, '');
  const headers = { 'user-agent': 'dream-recorder' };
  if (env.HF_TOKEN) headers.authorization = `Bearer ${env.HF_TOKEN}`;
  const start = await fetch(`${host}/gradio_api/call/run`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ data: [prompt, null, HEIGHT, WIDTH, sceneSeconds(seconds), 0, 'conv', false, true, false] }),
    signal: AbortSignal.timeout(30000),
  });
  if (!start.ok) throw fault(`space start ${start.status}`, start.status === 429 ? 'quota' : 'space');
  const { event_id: eventId } = await start.json();
  if (!eventId) throw fault('space gave no event', 'space');
  const stream = await fetch(`${host}/gradio_api/call/run/${eventId}`, { headers, signal: AbortSignal.timeout(240000) });
  const ev = lastEvent(await stream.text());
  if (!ev) throw fault('space closed without a result', 'space');
  if (ev.name === 'error') {
    const quota = /quota/i.test(ev.data);
    throw fault(`space: ${ev.data.slice(0, 200)}`, quota ? 'quota' : 'space', quota ? retryAfter(ev.data) : 0);
  }
  const file = JSON.parse(ev.data)[0];
  const url = String((file && file.url) || '');
  if (!url.startsWith(`${host}/`)) throw fault('space returned no file', 'space');
  const video = await fetch(url, { headers, signal: AbortSignal.timeout(120000) });
  if (!video.ok || !video.body) throw fault(`space file ${video.status}`, 'space');
  return video.arrayBuffer();
}
