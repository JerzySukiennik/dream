// Dream: G-Dream in the browser. Downloads the packed model once into Cache Storage, expands it to float32, runs the guided generator on WebGPU (WebAssembly as fallback), decodes the clip and encodes it as an MP4.

const ORT_VERSION = '1.31.1';
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const MUXER = 'https://cdn.jsdelivr.net/npm/mp4-muxer@5.2.2/+esm';
const ENLARGE = 4;
const OUT_FPS = 24;
const CODECS = ['avc1.42001f', 'avc1.4d001f', 'avc1.640028'];

let ready = null;

export const hasWebGPU = () => Boolean(globalThis.navigator && navigator.gpu);
export const canEncode = () => typeof globalThis.VideoEncoder === 'function' && typeof globalThis.VideoFrame === 'function';

function fail(message, code) {
  return Object.assign(new Error(message), { code });
}

async function download(url, cache, onBytes) {
  const hit = cache ? await cache.match(url) : null;
  if (hit) {
    const buf = await hit.arrayBuffer();
    onBytes(buf.byteLength);
    return buf;
  }
  const res = await fetch(url);
  if (!res.ok) throw fail('Nie udało się pobrać modelu.', 'model');
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.byteLength;
    onBytes(value.byteLength);
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  if (cache) await cache.put(url, new Response(out.slice().buffer)).catch(() => {});
  return out.buffer;
}

function unpack(manifest, packed) {
  const out = new Uint8Array(manifest.size);
  for (const e of manifest.tensors) {
    if (e.kind === 'raw') {
      out.set(new Uint8Array(packed, e.at, e.length), e.offset);
      continue;
    }
    const rows = e.moved[0];
    const cols = e.moved.slice(1).reduce((a, b) => a * b, 1);
    const q = new Int8Array(packed, e.at, rows * cols);
    const s = new Float32Array(packed.slice(e.scales, e.scales + rows * 4));
    const f = new Float32Array(rows * cols);
    if (e.axis === 0) {
      for (let r = 0; r < rows; r++) {
        const k = s[r];
        const o = r * cols;
        for (let c = 0; c < cols; c++) f[o + c] = q[o + c] * k;
      }
    } else {
      const R = cols;
      for (let c = 0; c < rows; c++) {
        const k = s[c];
        const o = c * R;
        for (let r = 0; r < R; r++) f[r * rows + c] = q[o + r] * k;
      }
    }
    out.set(new Uint8Array(f.buffer), e.offset);
  }
  return out;
}

export class Words {
  constructor(spec) {
    this.ids = new Map(spec.vocab.map((w, i) => [w, i]));
    this.ranks = new Map(spec.merges.map((m, i) => [m, i]));
    this.unk = this.ids.get(spec.unk) ?? 0;
    this.split = /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]+|[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}\s]+/gu;
  }

  word(w) {
    const parts = [...w];
    while (parts.length > 1) {
      let best = -1;
      let rank = Infinity;
      for (let i = 0; i < parts.length - 1; i++) {
        const r = this.ranks.get(`${parts[i]} ${parts[i + 1]}`);
        if (r !== undefined && r < rank) { rank = r; best = i; }
      }
      if (best < 0) break;
      parts.splice(best, 2, parts[best] + parts[best + 1]);
    }
    return parts.map((p) => this.ids.get(p) ?? this.unk);
  }

  encode(text) {
    const t = text.normalize('NFC').toLowerCase();
    return (t.match(this.split) || []).flatMap((w) => this.word(w));
  }
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function encoderConfig(width, height) {
  for (const codec of CODECS) {
    const config = { codec, width, height, bitrate: 1500000, framerate: OUT_FPS, avc: { format: 'avc' } };
    try {
      const r = await VideoEncoder.isConfigSupported(config);
      if (r.supported) return r.config;
    } catch (e) {
      continue;
    }
  }
  return null;
}

export class GDream {
  constructor(meta, ort, gen, dec, words, device) {
    this.meta = meta;
    this.ort = ort;
    this.gen = gen;
    this.dec = dec;
    this.words = words;
    this.device = device;
  }

  caption(text) {
    const m = this.meta;
    const ids = this.words.encode(text).slice(0, m.text_len).map((i) => i + m.n_special);
    while (ids.length < m.text_len) ids.push(m.pad);
    return ids;
  }

  async tokens(text, seed, onStep) {
    const m = this.meta;
    const { ort } = this;
    const L = m.grid[0] * m.grid[1] * m.grid[2];
    const V = m.n_video;
    const T = m.text_len;
    const base = m.n_special + m.n_text;
    const random = rng(seed);
    const text0 = this.caption(text);
    const seq = new BigInt64Array(2 * (T + L));
    for (let i = 0; i < T; i++) { seq[i] = BigInt(text0[i]); seq[T + L + i] = BigInt(m.pad); }
    const scale = new ort.Tensor('float32', new Float32Array([m.scale]), [1]);
    const tokens = new Int32Array(L);
    const decided = new Uint8Array(L);
    const conf = new Float64Array(L);
    const order = new Int32Array(L);
    for (let step = 0; step < m.steps; step++) {
      for (let j = 0; j < L; j++) {
        const v = BigInt(decided[j] ? tokens[j] + base : m.mask);
        seq[T + j] = v;
        seq[2 * T + L + j] = v;
      }
      const out = await this.gen.run({ seq: new ort.Tensor('int64', seq, [2, T + L]), scale });
      const probs = out.probs.data;
      out.probs.dispose?.();
      const tChoice = m.choice_temp * (1 - (step + 1) / m.steps);
      let masked = 0;
      for (let j = 0; j < L; j++) {
        if (decided[j]) { conf[j] = Infinity; continue; }
        masked++;
        const o = j * V;
        let u = random();
        let pick = V - 1;
        for (let k = 0; k < V; k++) {
          u -= probs[o + k];
          if (u <= 0) { pick = k; break; }
        }
        tokens[j] = pick;
        const g = -Math.log(-Math.log(Math.min(1 - 1e-7, Math.max(1e-10, random()))));
        conf[j] = Math.log(Math.max(1e-10, probs[o + pick])) + tChoice * g;
      }
      let keep = step === m.steps - 1 ? 0 : Math.floor(Math.cos((Math.PI / 2) * ((step + 1) / m.steps)) * L);
      keep = Math.max(0, Math.min(keep, masked - 1));
      for (let j = 0; j < L; j++) order[j] = j;
      order.sort((a, b) => conf[a] - conf[b]);
      decided.fill(1);
      for (let r = 0; r < keep; r++) decided[order[r]] = 0;
      if (onStep) onStep(step + 1, m.steps);
      await new Promise((r) => setTimeout(r, 0));
    }
    return tokens;
  }

  async frames(tokens) {
    const m = this.meta;
    const ids = BigInt64Array.from(tokens, (t) => BigInt(t));
    const out = await this.dec.run({ ids: new this.ort.Tensor('int64', ids, [1, ...m.grid]) });
    const f = out.frames.data;
    const px = new Uint8ClampedArray(f.length);
    for (let i = 0; i < f.length; i++) px[i] = f[i];
    out.frames.dispose?.();
    return px;
  }

  async mp4(px) {
    const m = this.meta;
    const W = m.width * ENLARGE;
    const H = m.height * ENLARGE;
    const config = await encoderConfig(W, H);
    if (!config) throw fail('Ta przeglądarka nie umie zapisać filmu.', 'encoder');
    const { Muxer, ArrayBufferTarget } = await import(MUXER);
    const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: 'avc', width: W, height: H, frameRate: OUT_FPS }, fastStart: 'in-memory' });
    let broken = null;
    const enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => { broken = e; } });
    enc.configure(config);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(W, H);
    const d = img.data;
    const frame = m.height * m.width * 3;
    const per = OUT_FPS / m.fps;
    const total = m.frames * per;
    const us = 1e6 / OUT_FPS;
    for (let o = 0; o < total; o++) {
      const s = o / per;
      const a = Math.floor(s);
      const b = Math.min(a + 1, m.frames - 1);
      const w = s - a;
      const fa = a * frame;
      const fb = b * frame;
      for (let y = 0; y < H; y++) {
        const sy = (y / ENLARGE) | 0;
        for (let x = 0; x < W; x++) {
          const si = (sy * m.width + ((x / ENLARGE) | 0)) * 3;
          const di = (y * W + x) * 4;
          d[di] = px[fa + si] + (px[fb + si] - px[fa + si]) * w;
          d[di + 1] = px[fa + si + 1] + (px[fb + si + 1] - px[fa + si + 1]) * w;
          d[di + 2] = px[fa + si + 2] + (px[fb + si + 2] - px[fa + si + 2]) * w;
          d[di + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      const vf = new VideoFrame(canvas, { timestamp: Math.round(o * us), duration: Math.round(us) });
      enc.encode(vf, { keyFrame: o % (OUT_FPS * 2) === 0 });
      vf.close();
      if (broken) break;
      if (enc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 0));
    }
    await enc.flush();
    enc.close();
    if (broken) throw fail('Nie udało się zapisać filmu.', 'encoder');
    muxer.finalize();
    return muxer.target.buffer;
  }

  async render(text, { seed = Math.floor(Math.random() * 2 ** 31), onStep } = {}) {
    const tokens = await this.tokens(text, seed, onStep);
    const px = await this.frames(tokens);
    return { film: await this.mp4(px), seed, seconds: this.meta.frames / this.meta.fps };
  }
}

export function loadGDream(base, onProgress = () => {}) {
  if (!ready) {
    ready = open(base, onProgress).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

async function open(base, onProgress) {
  if (!canEncode()) throw fail('Ta przeglądarka nie umie zapisać filmu. Otwórz Dream w Chrome albo w nowym Safari.', 'encoder');
  const meta = await (await fetch(`${base}/meta.json`, { cache: 'no-store' })).json();
  const root = `${base}/${meta.version}`;
  const cacheName = `gdream-${meta.version}`;
  let cache = null;
  try {
    cache = await caches.open(cacheName);
    for (const k of await caches.keys()) if (k.startsWith('gdream-') && k !== cacheName) await caches.delete(k);
  } catch (e) {
    cache = null;
  }
  const parts = meta.parts || {};
  const sizes = meta.sizes || {};
  const names = [meta.vocab, ...['gen', 'dec'].flatMap((k) => [meta.files[k].graph, meta.files[k].manifest, meta.files[k].pack])];
  const total = names.reduce((a, n) => a + (sizes[n] || 0), 0);
  let got = 0;
  const tick = (n) => { got += n; onProgress({ stage: 'download', got, total }); };
  const fetchFile = async (name) => {
    const n = parts[name] || 0;
    if (!n) return download(`${root}/${name}`, cache, tick);
    const bufs = [];
    for (let i = 0; i < n; i++) bufs.push(await download(`${root}/${name}.${i}`, cache, tick));
    const out = new Uint8Array(bufs.reduce((a, b) => a + b.byteLength, 0));
    let at = 0;
    for (const b of bufs) { out.set(new Uint8Array(b), at); at += b.byteLength; }
    return out.buffer;
  };
  const [vocab, genGraph, genManifest, genPack, decGraph, decManifest, decPack] = await Promise.all(names.map(fetchFile));
  onProgress({ stage: 'load', got: total, total });
  const ort = await import(`${ORT_BASE}ort.webgpu.min.mjs`);
  ort.env.wasm.wasmPaths = ORT_BASE;
  ort.env.logLevel = 'error';
  const gpu = hasWebGPU() && Boolean(await navigator.gpu.requestAdapter().catch(() => null));
  if (!gpu) ort.env.wasm.proxy = true;
  const text = new TextDecoder();
  const make = async (graph, manifest, packed, bin, providers) => {
    const weights = unpack(JSON.parse(text.decode(manifest)), packed);
    return ort.InferenceSession.create(new Uint8Array(graph), {
      executionProviders: providers,
      graphOptimizationLevel: 'all',
      logSeverityLevel: 3,
      externalData: [{ path: bin, data: weights }],
    });
  };
  const gen = await make(genGraph, genManifest, genPack, 'gen.bin', gpu ? ['webgpu', 'wasm'] : ['wasm']);
  const dec = await make(decGraph, decManifest, decPack, 'dec.bin', gpu ? ['webgpu', 'wasm'] : ['wasm']);
  const words = new Words(JSON.parse(text.decode(vocab)));
  onProgress({ stage: 'ready', got: total, total });
  return new GDream(meta, ort, gen, dec, words, gpu ? 'webgpu' : 'wasm');
}
