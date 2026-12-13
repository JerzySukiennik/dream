// Dream: plays a dream's scenes in order on two video elements, cross-fading picture and sound through the slab.

const FADE_MS = 700;

function loaded(v) {
  if (v.readyState >= 2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const ok = () => { off(); resolve(); };
    const bad = () => { off(); reject(new Error('Film nie chce się odtworzyć.')); };
    const off = () => { v.removeEventListener('loadeddata', ok); v.removeEventListener('error', bad); };
    v.addEventListener('loadeddata', ok);
    v.addEventListener('error', bad);
  });
}

export class Player {
  constructor(device, a, b) {
    this.device = device;
    this.videos = [a, b];
    this.urls = [];
    this.id = null;
    this.total = 0;
    this.active = 0;
    this.index = 0;
    this.nextIndex = 0;
    this.before = 0;
    this.fadeAt = 0;
    this.playing = false;
    this.muted = false;
    this.loop = true;
    this.unlocked = false;
    this.finish = null;
    device.onFrame = () => this.tick();
    for (const v of this.videos) v.addEventListener('ended', () => this.ended(v));
  }

  get cur() { return this.videos[this.active]; }
  get other() { return this.videos[1 - this.active]; }
  get position() { return this.before + (this.cur.currentTime || 0); }

  point(v, url) {
    if (v.dataset.url === url) return;
    v.dataset.url = url;
    v.src = url;
  }

  vol(v, x) {
    try { v.volume = Math.min(1, Math.max(0, x)); } catch (e) { return; }
  }

  showCur() {
    const v = this.cur;
    this.device.show(3, v, v.videoWidth ? [v.videoWidth, v.videoHeight] : undefined);
  }

  async load(id, urls, total) {
    this.stop();
    this.id = id;
    this.urls = urls;
    this.total = total || 0;
    this.active = 0;
    this.index = 0;
    this.before = 0;
    const v = this.videos[0];
    this.point(v, urls[0]);
    await loaded(v);
    v.currentTime = 0;
    this.prime();
  }

  prime() {
    this.point(this.other, this.urls[(this.index + 1) % this.urls.length]);
  }

  async play() {
    const v = this.cur;
    v.muted = this.muted;
    this.vol(v, 1);
    try {
      await v.play();
    } catch (e) {
      v.muted = true;
      await v.play();
    }
    if (!this.unlocked) {
      this.unlocked = true;
      const o = this.other;
      o.muted = this.muted;
      this.vol(o, 0);
      o.play().then(() => { if (!this.fadeAt) { o.pause(); o.currentTime = 0; } }).catch(() => {});
    }
    this.playing = true;
    this.showCur();
  }

  pause() {
    if (this.fadeAt) this.swap();
    this.playing = false;
    for (const v of this.videos) v.pause();
  }

  stop() {
    this.playing = false;
    this.fadeAt = 0;
    for (const v of this.videos) v.pause();
    this.device.setNext(null);
  }

  setMuted(m) {
    this.muted = m;
    this.cur.muted = m;
    if (this.fadeAt) this.other.muted = m;
  }

  hasNext() {
    return this.loop || this.index < this.urls.length - 1;
  }

  begin(volume) {
    const o = this.other;
    this.nextIndex = (this.index + 1) % this.urls.length;
    o.currentTime = 0;
    o.muted = this.muted;
    this.vol(o, volume);
    o.play().catch(() => {});
  }

  tick() {
    if (!this.playing) return;
    const v = this.cur;
    const o = this.other;
    if (!this.fadeAt) {
      if (v.duration && v.duration - v.currentTime <= FADE_MS / 1000 && this.hasNext() && o.readyState >= 2) {
        this.begin(0);
        this.fadeAt = performance.now();
      }
      return;
    }
    const f = Math.min(1, (performance.now() - this.fadeAt) / FADE_MS);
    const k = f * f * (3 - 2 * f);
    this.device.setNext(o, k);
    this.vol(v, 1 - k);
    this.vol(o, k);
    if (f >= 1) this.swap();
  }

  swap() {
    const old = this.cur;
    this.before = this.nextIndex === 0 ? 0 : this.before + (old.duration || 0);
    this.active = 1 - this.active;
    this.index = this.nextIndex;
    this.fadeAt = 0;
    old.pause();
    this.vol(this.cur, 1);
    this.showCur();
    this.prime();
  }

  ended(v) {
    if (!this.playing || v !== this.cur || this.fadeAt) return;
    if (!this.hasNext()) {
      this.playing = false;
      const done = this.finish;
      this.finish = null;
      if (done) done();
      return;
    }
    this.begin(1);
    this.swap();
  }

  async playOnce() {
    this.loop = false;
    try {
      await this.load(this.id, this.urls, this.total);
      const end = new Promise((resolve) => { this.finish = resolve; });
      await this.play();
      await end;
    } finally {
      this.loop = true;
    }
  }
}
