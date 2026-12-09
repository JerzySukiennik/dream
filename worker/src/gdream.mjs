// Dream API: renders one scene with G-Dream, our own text-to-video model, through the small HTTP server that hosts it (tools/serve.py in the g-dream repo). Silent, 448x128, four seconds.

const WIDTH = 448;
const HEIGHT = 128;
const WORDS = 40;

export const GDREAM_SIZE = [WIDTH, HEIGHT];
export const GDREAM_SECONDS = 4;

export const hasGdream = (env) => Boolean(env.GDREAM_HOST);

function fault(message, code) {
  return Object.assign(new Error(message), { code });
}

export function captionOf(scene) {
  const own = String(scene.caption || '').trim();
  if (own) return own;
  return String(scene.prompt || '').split(/\s+Audio:/)[0].split(/\s+/).slice(0, WORDS).join(' ');
}

export async function renderGdream(env, scene) {
  const host = String(env.GDREAM_HOST).replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${host}/scene`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: captionOf(scene) }),
      signal: AbortSignal.timeout(280000),
    });
  } catch (e) {
    throw fault(`gdream unreachable: ${e.message}`, 'offline');
  }
  if (!res.ok) throw fault(`gdream answered ${res.status}`, 'gdream');
  const film = await res.arrayBuffer();
  if (film.byteLength < 1000) throw fault('gdream sent an empty film', 'gdream');
  return film;
}
