// Dream: page logic. A journal of one's own without an account, telling a dream by voice or text, rendering it with G-Dream in this browser (or the LTX-2.5 Space on a local copy), player and journal.

import { Device, LOOKS, MATERIALS, DEFAULT_LOOK } from './device.js';
import { Player } from './player.js';
import { Recorder } from './recorder.js';
import { exportFilm, saveFrame, canExport } from './export.js';
import { loadGDream, canEncode } from './gdream.js';
import { API } from './config.js';

const $ = (id) => document.getElementById(id);
const el = {
  stage: $('stage'), canvas: $('device'), slabHit: $('slabHit'), filmA: $('filmA'), filmB: $('filmB'),
  compose: $('compose'), text: $('text'), mic: $('mic'), micLabel: $('micLabel'), go: $('go'), composeNote: $('composeNote'), composeErr: $('composeErr'),
  dream: $('dream'), dreamDate: $('dreamDate'), dreamTitle: $('dreamTitle'), dreamStatus: $('dreamStatus'),
  playBtn: $('playBtn'), soundBtn: $('soundBtn'), saveBtn: $('saveBtn'), frameBtn: $('frameBtn'), textBtn: $('textBtn'), retryBtn: $('retryBtn'), delBtn: $('delBtn'),
  told: $('told'), toldText: $('toldText'), toldScenes: $('toldScenes'),
  journal: $('journal'), dreams: $('dreams'), journalEmpty: $('journalEmpty'), newBtn: $('newBtn'),
  lookBtn: $('lookBtn'), lookMenu: $('lookMenu'), lookSeg: $('lookSeg'), matSeg: $('matSeg'), engineLabel: $('engineLabel'), engineSeg: $('engineSeg'),
  confirm: $('confirm'), confirmText: $('confirmText'), confirmNo: $('confirmNo'), confirmYes: $('confirmYes'),
};

const store = {
  get: (k, d) => { try { return localStorage.getItem(`dream.${k}`) ?? d; } catch (e) { return d; } },
  set: (k, v) => { try { localStorage.setItem(`dream.${k}`, v); } catch (e) { return; } },
  del: (k) => { try { localStorage.removeItem(`dream.${k}`); } catch (e) { return; } },
};

const ENGINES = { gdream: { label: 'G-Dream' }, space: { label: 'LTX-2.5' } };
const MODEL_MB = 77;

const state = {
  token: store.get('token', ''),
  engines: ['gdream'],
  engine: store.get('engine', 'gdream'),
  dreams: [],
  current: null,
  detail: {},
  posters: new Map(),
  films: new Map(),
  work: null,
  sound: store.get('sound', '1') === '1',
  look: LOOKS[store.get('look', DEFAULT_LOOK)] ? store.get('look', DEFAULT_LOOK) : DEFAULT_LOOK,
  material: MATERIALS[store.get('material', 'beton')] ? store.get('material', 'beton') : 'beton',
  playing: false,
  touched: false,
  pollTimer: 0,
  exporting: false,
  driving: false,
};

const device = new Device(el.canvas);
const player = new Player(device, el.filmA, el.filmB);
const recorder = new Recorder();
const fmtDate = new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
const fmtDay = new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'long' });
const fmtTime = new Intl.DateTimeFormat('pl-PL', { hour: '2-digit', minute: '2-digit' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isPending = (d) => d.status === 'queued' || d.status === 'running';
const engineOf = (d) => (d && d.media && d.media.engine) || 'space';
const isOurs = (d) => engineOf(d) === 'gdream';
const find = (id) => state.dreams.find((d) => d.id === id);

function applyLook() {
  device.setLook(LOOKS[state.look], MATERIALS[state.material]);
  document.documentElement.dataset.material = state.material;
}
applyLook();
player.muted = !state.sound;

async function session() {
  const r = await fetch(`${API}/api/hello`, { method: 'POST' }).catch(() => null);
  const data = r ? await r.json().catch(() => ({})) : {};
  if (!r || !r.ok || !data.token) throw new Error(data.error || 'Brak połączenia z serwerem snów.');
  state.token = data.token;
  store.set('token', data.token);
}

async function api(path, opts = {}, again = true) {
  if (!state.token) await session();
  let res;
  try {
    res = await fetch(API + path, { ...opts, headers: { ...(opts.headers || {}), authorization: `Bearer ${state.token}` } });
  } catch (e) {
    throw new Error('Brak połączenia z serwerem snów.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.code === 'auth' && again) {
    store.del('token');
    state.token = '';
    return api(path, opts, false);
  }
  if (!res.ok) throw Object.assign(new Error(data.error || 'Coś poszło nie tak.'), { code: data.code, status: res.status });
  return data;
}

async function blobUrl(path) {
  const res = await fetch(API + path, { headers: { authorization: `Bearer ${state.token}` } });
  if (!res.ok) throw new Error('Nie udało się pobrać pliku.');
  return URL.createObjectURL(await res.blob());
}

function show(section) {
  for (const s of [el.compose, el.dream]) {
    const on = s === section;
    if (on && s.hidden) {
      s.hidden = false;
      s.classList.remove('enter');
      void s.offsetWidth;
      s.classList.add('enter');
    } else if (!on) {
      s.hidden = true;
    }
  }
}

async function boot() {
  el.stage.classList.add('rise');
  buildMenu();
  new ResizeObserver(() => device.resize()).observe(el.canvas);
  el.composeNote.textContent = '';
  try {
    if (!state.token) await session();
    const s = await api('/api/state');
    state.engines = (s.engines || ['gdream']).filter((id) => ENGINES[id]);
    if (!state.engines.includes(state.engine)) state.engine = state.engines[0];
    buildMenu();
    syncNote();
    el.journal.hidden = false;
    await refresh();
    const pending = state.dreams.find(isPending);
    if (pending) openDream(pending.id, false);
    else openCompose(false);
  } catch (e) {
    openCompose(false);
    el.composeErr.textContent = e.message;
  }
}

function syncNote() {
  el.composeNote.textContent = state.engine === 'gdream' ? `Film liczy nasz model G-Dream na tym urządzeniu. Za pierwszym razem pobiera się ${MODEL_MB} MB.` : '';
}

function sync(dreams) {
  const before = state.current ? find(state.current) : null;
  state.dreams = dreams;
  renderJournal();
  const now = state.current ? find(state.current) : null;
  if (now && before && before.status !== now.status && !(isPending(before) && isPending(now))) openDream(now.id, state.touched && now.status === 'ready');
  else if (now && isPending(now)) renderStatus(now);
}

function replace(d) {
  sync(state.dreams.map((x) => (x.id === d.id ? { ...x, ...d } : x)));
}

async function refresh() {
  clearTimeout(state.pollTimer);
  try {
    const r = await api('/api/dreams');
    sync(r.dreams);
  } catch (e) {
    return;
  }
  const pending = state.dreams.filter(isPending);
  if (pending.length) {
    if (pending.some((d) => !isOurs(d))) state.pollTimer = setTimeout(refresh, pending.every((d) => d.stage === 'limit') ? 60000 : 8000);
    drive();
  }
}

async function drive() {
  if (state.driving) return;
  state.driving = true;
  try {
    for (;;) {
      const next = [...state.dreams].reverse().find(isPending);
      if (!next) break;
      if (isOurs(next)) {
        await dreamHere(next);
        const after = find(next.id);
        if (after && isPending(after)) break;
        continue;
      }
      const r = await api(`/api/dreams/${next.id}/advance`, { method: 'POST' });
      replace(r.dream);
      if (r.wait) await sleep(r.wait * 1000);
    }
  } catch (e) {
    await sleep(5000);
  }
  state.driving = false;
}

function setWork(id, text) {
  state.work = { id, text };
  const d = find(id);
  if (d && state.current === id) renderStatus(d);
}

async function dreamHere(d) {
  const id = d.id;
  try {
    const full = state.detail[id] && state.detail[id].scenes ? state.detail[id] : (await api(`/api/dreams/${id}`)).dream;
    state.detail[id] = full;
    const n = full.scenes.length;
    const g = await loadGDream(`${API}/api/model`, (p) => {
      if (p.stage === 'download' && p.total) setWork(id, `Pobieram model · ${Math.round(p.got / 1e6)} z ${Math.round(p.total / 1e6)} MB`);
      else if (p.stage === 'load') setWork(id, 'Uruchamiam model');
    });
    let done = (full.media && full.media.done) || (find(id) && find(id).media && find(id).media.done) || 0;
    while (done < n) {
      const s = full.scenes[done];
      const head = n > 1 ? `Śni się scena ${done + 1} z ${n}` : 'Sen się wywołuje';
      setWork(id, head);
      const clip = await g.render(s.caption || s.prompt, { onStep: (k, all) => setWork(id, `${head} · ${Math.round((k / all) * 100)}%`) });
      setWork(id, `${head} · zapisuję`);
      const r = await api(`/api/dreams/${id}/scene/${done}`, { method: 'PUT', headers: { 'content-type': 'video/mp4' }, body: clip.film });
      done += 1;
      state.work = null;
      replace(r.dream);
    }
  } catch (e) {
    state.work = null;
    const message = e.code === 'encoder' || e.code === 'model' ? e.message : 'Nie udało się wyśnić tego snu na tym urządzeniu.';
    const r = await api(`/api/dreams/${id}/fail`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: message }) }).catch(() => null);
    if (r) replace(r.dream);
    else throw e;
  }
}

function stageText(d) {
  if (state.work && state.work.id === d.id) return state.work.text;
  const s = d.stage || '';
  const m = s.match(/^scene:(\d+)\/(\d+)$/);
  if (isOurs(d)) return state.driving ? 'Czeka w kolejce' : 'Zaczynam';
  if (m) return Number(m[2]) > 1 ? `Śni się scena ${m[1]} z ${m[2]}` : 'Sen się wywołuje';
  if (s === 'limit') {
    const until = d.media && d.media.exact && d.media.until;
    if (!until) return 'Darmowa karta graficzna ma na dziś dość. Dokończę, gdy limit wróci';
    const when = new Date(until);
    return `Darmowa karta graficzna ma na dziś dość. Dokończę ${when.getDate() === new Date().getDate() ? 'o' : 'jutro o'} ${fmtTime.format(when)}`;
  }
  return 'Zaczynam';
}

function renderStatus(d) {
  if (isPending(d)) {
    const min = Math.floor((Date.now() - d.created) / 60000);
    const waited = min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
    const show = min >= 1 && d.stage !== 'limit' && !(state.work && state.work.id === d.id);
    el.dreamStatus.textContent = `${stageText(d)}${show ? ` · ${waited}` : ''}`;
  } else if (d.status === 'failed') {
    el.dreamStatus.textContent = d.error || 'Ten sen się nie wywołał.';
  } else {
    el.dreamStatus.textContent = '';
  }
}

function metaText(d) {
  if (isPending(d)) return 'wywołuje się';
  if (d.status === 'failed') return 'nie udał się';
  const s = d.media && d.media.seconds ? ` · ${Math.round(d.media.seconds)} s` : '';
  return `${fmtDay.format(new Date(d.created))}${s}`;
}

function renderJournal() {
  el.journalEmpty.hidden = state.dreams.length > 0;
  const keep = new Map([...el.dreams.children].map((li) => [li.dataset.id, li]));
  el.dreams.textContent = '';
  for (const d of state.dreams) {
    let li = keep.get(d.id);
    if (!li) {
      li = document.createElement('li');
      li.dataset.id = d.id;
      const b = document.createElement('button');
      b.className = 'dream-row';
      b.innerHTML = '<span class="thumb"><i></i></span><span class="dream-name"></span><span class="dream-meta"></span>';
      b.addEventListener('click', () => { state.touched = true; openDream(d.id, true); window.scrollTo({ top: 0, behavior: 'smooth' }); });
      li.appendChild(b);
    }
    const b = li.firstChild;
    b.setAttribute('aria-current', String(d.id === state.current));
    b.querySelector('.dream-name').textContent = d.title || 'Sen';
    b.querySelector('.dream-meta').textContent = metaText(d);
    const thumb = b.querySelector('.thumb');
    thumb.className = `thumb${isPending(d) ? ' wait' : d.status === 'failed' ? ' off' : ''}`;
    if (d.status === 'ready' && d.media && d.media.poster && !thumb.dataset.done) {
      thumb.dataset.done = '1';
      poster(d.id).then((url) => { thumb.firstChild.style.backgroundImage = `url(${url})`; }).catch(() => { delete thumb.dataset.done; });
    }
    el.dreams.appendChild(li);
  }
}

function poster(id) {
  if (!state.posters.has(id)) state.posters.set(id, blobUrl(`/api/media/${id}/poster`));
  return state.posters.get(id);
}

function scenes(d) {
  if (!state.films.has(d.id)) {
    const n = (d.media && d.media.n) || 1;
    const all = Promise.all(Array.from({ length: n }, (_, i) => blobUrl(`/api/media/${d.id}/video/${i}`)));
    all.catch(() => state.films.delete(d.id));
    state.films.set(d.id, all);
  }
  return state.films.get(d.id);
}

async function makePoster(d, url) {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.src = url;
  await new Promise((resolve, reject) => { v.onloadeddata = resolve; v.onerror = reject; });
  v.currentTime = Math.min(v.duration * 0.4, Math.max(0, v.duration - 0.2));
  await new Promise((resolve) => { v.onseeked = resolve; });
  const c = document.createElement('canvas');
  c.width = 640;
  c.height = Math.round((640 * v.videoHeight) / v.videoWidth);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.86));
  v.removeAttribute('src');
  v.load();
  if (!blob) return;
  await api(`/api/media/${d.id}/poster`, { method: 'PUT', headers: { 'content-type': 'image/jpeg' }, body: blob });
  d.media.poster = true;
  state.posters.set(d.id, Promise.resolve(URL.createObjectURL(blob)));
  renderJournal();
}

function openCompose(focus) {
  stopFilm();
  state.current = null;
  device.show(0);
  show(el.compose);
  renderJournal();
  syncGo();
  if (focus) el.text.focus();
}

function stopFilm() {
  state.playing = false;
  player.stop();
  setPlayLabel();
}

function setPlayLabel() {
  el.playBtn.querySelector('span').textContent = state.playing ? 'Zatrzymaj' : 'Odtwórz';
  el.playBtn.querySelector('svg').innerHTML = state.playing ? '<path d="M8 5.5v13M16 5.5v13" stroke-width="2.4"/>' : '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/>';
}

async function openDream(id, autoplay) {
  const d = find(id);
  if (!d) { openCompose(false); return; }
  stopFilm();
  state.current = id;
  el.dreamDate.textContent = `${fmtDate.format(new Date(d.created))}${isOurs(d) ? ' · G-Dream' : ''}`;
  el.dreamTitle.textContent = d.title || 'Sen';
  el.told.hidden = true;
  el.textBtn.setAttribute('aria-expanded', 'false');
  const ready = d.status === 'ready';
  el.playBtn.hidden = !ready;
  el.soundBtn.hidden = !ready || isOurs(d);
  el.saveBtn.hidden = !ready || !canExport();
  el.frameBtn.hidden = !ready;
  el.retryBtn.hidden = d.status !== 'failed';
  el.slabHit.disabled = !ready;
  renderStatus(d);
  show(el.dream);
  el.dream.classList.remove('enter');
  void el.dream.offsetWidth;
  el.dream.classList.add('enter');
  renderJournal();

  if (isPending(d)) { device.show(2); return; }
  if (!ready) { device.show(0); return; }
  device.show(2);
  try {
    if (d.media.poster) {
      const img = new Image();
      img.src = await poster(id);
      await img.decode();
      if (state.current !== id) return;
      device.show(3, img, [img.naturalWidth, img.naturalHeight]);
    }
    const urls = await scenes(d);
    if (state.current !== id) return;
    await player.load(id, urls, d.media.seconds);
    if (state.current !== id) return;
    if (!d.media.poster) {
      player.showCur();
      makePoster(d, urls[0]).catch(() => {});
    }
    if (autoplay) await play();
  } catch (e) {
    if (state.current === id) el.dreamStatus.textContent = e.message;
  }
}

async function play() {
  const d = find(state.current);
  if (!d || d.status !== 'ready') return;
  try {
    if (player.id !== d.id) await player.load(d.id, await scenes(d), d.media.seconds);
    if (state.current !== d.id) return;
    player.muted = !state.sound || isOurs(d);
    await player.play();
    state.playing = true;
  } catch (e) {
    el.dreamStatus.textContent = e.message;
  }
  setPlayLabel();
}

function togglePlay() {
  state.touched = true;
  if (state.exporting) return;
  if (state.playing) {
    state.playing = false;
    player.pause();
    device.hold();
    setPlayLabel();
  } else {
    play();
  }
}

el.playBtn.addEventListener('click', togglePlay);
el.slabHit.addEventListener('click', togglePlay);

el.soundBtn.addEventListener('click', () => {
  state.sound = !state.sound;
  store.set('sound', state.sound ? '1' : '0');
  player.setMuted(!state.sound);
  syncSound();
});
function syncSound() {
  el.soundBtn.setAttribute('aria-pressed', String(state.sound));
  el.soundBtn.querySelector('span').textContent = state.sound ? 'Dźwięk' : 'Bez dźwięku';
}

el.textBtn.addEventListener('click', async () => {
  const open = el.told.hidden;
  el.textBtn.setAttribute('aria-expanded', String(open));
  if (!open) { el.told.hidden = true; return; }
  const id = state.current;
  try {
    if (!state.detail[id] || !state.detail[id].scenes) state.detail[id] = (await api(`/api/dreams/${id}`)).dream;
    if (state.current !== id) return;
    el.toldText.textContent = state.detail[id].text;
    el.toldScenes.textContent = '';
    const short = isOurs(find(id) || state.detail[id]);
    for (const s of state.detail[id].scenes) {
      const li = document.createElement('li');
      li.textContent = (short && s.caption) || s.prompt;
      el.toldScenes.appendChild(li);
    }
    el.told.hidden = false;
  } catch (e) {
    el.dreamStatus.textContent = e.message;
  }
});

function fileName(d) {
  return (d.title || 'sen').replace(/ł/g, 'l').replace(/Ł/g, 'L').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'sen';
}

el.frameBtn.addEventListener('click', async () => {
  const d = find(state.current);
  if (!d || state.exporting) return;
  try {
    await saveFrame(device, fileName(d));
  } catch (e) {
    el.dreamStatus.textContent = 'Nie udało się zapisać klatki.';
  }
});

el.saveBtn.addEventListener('click', async () => {
  if (state.exporting) return;
  const d = find(state.current);
  if (!d || d.status !== 'ready') return;
  state.touched = true;
  state.exporting = true;
  const label = el.saveBtn.querySelector('span');
  el.saveBtn.classList.add('busy');
  try {
    if (player.id !== d.id) await player.load(d.id, await scenes(d), d.media.seconds);
    state.playing = true;
    setPlayLabel();
    await exportFilm(device, player, fileName(d), (left) => { label.textContent = `Zapisuję ${Math.ceil(left)} s`; });
    await player.load(d.id, await scenes(d), d.media.seconds);
    await play();
  } catch (e) {
    el.dreamStatus.textContent = 'Nie udało się zapisać filmu.';
  }
  label.textContent = 'Zapisz MP4';
  el.saveBtn.classList.remove('busy');
  state.exporting = false;
});

el.retryBtn.addEventListener('click', async () => {
  try {
    const r = await api(`/api/dreams/${state.current}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ engine: state.engine }) });
    state.detail[r.dream.id] = r.dream;
    await refresh();
    openDream(state.current, false);
  } catch (e) {
    el.dreamStatus.textContent = e.message;
  }
});

el.delBtn.addEventListener('click', () => {
  const d = find(state.current);
  if (!d) return;
  el.confirmText.textContent = `Usunąć sen „${d.title || 'Sen'}” na zawsze?`;
  el.confirm.hidden = false;
});
el.confirmNo.addEventListener('click', () => { el.confirm.hidden = true; });
el.confirm.addEventListener('click', (e) => { if (e.target === el.confirm) el.confirm.hidden = true; });
el.confirmYes.addEventListener('click', async () => {
  el.confirm.hidden = true;
  const id = state.current;
  try {
    await api(`/api/dreams/${id}`, { method: 'DELETE' });
    state.posters.delete(id);
    state.films.delete(id);
    openCompose(false);
    await refresh();
  } catch (e) {
    el.dreamStatus.textContent = e.message;
  }
});

el.newBtn.addEventListener('click', () => { openCompose(true); window.scrollTo({ top: 0, behavior: 'smooth' }); });

function syncGo() {
  el.go.disabled = el.text.value.trim().length < 12 || el.go.dataset.busy === '1';
}
el.text.addEventListener('input', () => { el.composeErr.textContent = ''; syncGo(); });

function clock(ms) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

async function stopRecording() {
  el.mic.setAttribute('aria-pressed', 'false');
  el.mic.setAttribute('aria-busy', 'true');
  el.micLabel.textContent = 'Przepisuję';
  device.show(0);
  try {
    const blob = await recorder.stop();
    if (blob && blob.size > 800) {
      const r = await api('/api/transcribe', { method: 'POST', headers: { 'content-type': blob.type || 'audio/webm' }, body: blob });
      if (r.text) {
        el.text.value = `${el.text.value.trim()} ${r.text}`.trim();
        el.text.dispatchEvent(new Event('input'));
      } else {
        el.composeErr.textContent = 'Nic nie usłyszałem. Spróbuj jeszcze raz.';
      }
    }
  } catch (e) {
    el.composeErr.textContent = e.message;
  }
  el.mic.removeAttribute('aria-busy');
  el.micLabel.textContent = 'Opowiedz';
}

el.mic.addEventListener('click', async () => {
  state.touched = true;
  el.composeErr.textContent = '';
  if (recorder.active) { await stopRecording(); return; }
  try {
    await recorder.start((level, ms) => { device.setLevel(level); el.micLabel.textContent = `Słucham ${clock(ms)}`; }, stopRecording);
    el.mic.setAttribute('aria-pressed', 'true');
    el.micLabel.textContent = 'Słucham 0:00';
    device.show(1);
  } catch (e) {
    el.composeErr.textContent = 'Nie mam dostępu do mikrofonu. Możesz też wpisać sen.';
  }
});

el.go.addEventListener('click', async () => {
  state.touched = true;
  const text = el.text.value.trim();
  if (text.length < 12) return;
  if (state.engine === 'gdream' && !canEncode()) {
    el.composeErr.textContent = 'Ta przeglądarka nie umie zapisać filmu. Otwórz Dream w Chrome albo w nowym Safari.';
    return;
  }
  el.go.dataset.busy = '1';
  el.go.textContent = 'Rozpisuję sen';
  el.composeErr.textContent = '';
  syncGo();
  device.show(2);
  try {
    const r = await api('/api/dreams', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, engine: state.engine }) });
    el.text.value = '';
    state.dreams.unshift(r.dream);
    state.detail[r.dream.id] = r.dream;
    openDream(r.dream.id, false);
    refresh();
  } catch (e) {
    el.composeErr.textContent = e.message;
    device.show(0);
  }
  el.go.dataset.busy = '';
  el.go.textContent = 'Wywołaj sen';
  syncGo();
});

function buildMenu() {
  const fill = (host, items, key, after) => {
    host.textContent = '';
    for (const [id, item] of Object.entries(items)) {
      const b = document.createElement('button');
      b.textContent = item.label;
      b.setAttribute('aria-pressed', String(state[key] === id));
      b.addEventListener('click', () => {
        state[key] = id;
        store.set(key, id);
        applyLook();
        if (after) after();
        buildMenu();
      });
      host.appendChild(b);
    }
  };
  fill(el.lookSeg, LOOKS, 'look');
  fill(el.matSeg, MATERIALS, 'material');
  fill(el.engineSeg, Object.fromEntries(state.engines.map((id) => [id, ENGINES[id]])), 'engine', syncNote);
  el.engineLabel.hidden = state.engines.length < 2;
  el.engineSeg.hidden = state.engines.length < 2;
}
el.lookBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const open = el.lookMenu.hidden;
  el.lookMenu.hidden = !open;
  el.lookBtn.setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (e) => {
  if (!el.lookMenu.hidden && !el.lookMenu.contains(e.target)) {
    el.lookMenu.hidden = true;
    el.lookBtn.setAttribute('aria-expanded', 'false');
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { el.confirm.hidden = true; el.lookMenu.hidden = true; }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (state.playing && !state.exporting) { player.pause(); device.hold(); }
  } else {
    if (state.playing && !state.exporting) player.play().catch(() => {});
    else if (device.mode === 1 || device.mode === 2) device.start();
    if (state.token && state.dreams.some(isPending)) refresh();
  }
});

syncSound();
boot();
