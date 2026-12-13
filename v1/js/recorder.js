// Dream: microphone capture for telling a dream, with a live level for the slab.

const TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
const MAX_MS = 4 * 60 * 1000;

export class Recorder {
  constructor() {
    this.active = false;
  }

  async start(onLevel, onLimit) {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    const type = TYPES.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t));
    this.rec = new MediaRecorder(this.stream, type ? { mimeType: type, audioBitsPerSecond: 48000 } : undefined);
    this.chunks = [];
    this.rec.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
    this.rec.start(1000);
    this.active = true;
    this.startedAt = performance.now();

    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    const src = this.ctx.createMediaStreamSource(this.stream);
    const an = this.ctx.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    const loop = () => {
      if (!this.active) return;
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      onLevel(Math.min(1, Math.sqrt(sum / buf.length) * 5.5), performance.now() - this.startedAt);
      if (performance.now() - this.startedAt > MAX_MS) { onLimit(); return; }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.active) { resolve(null); return; }
      this.active = false;
      cancelAnimationFrame(this.raf);
      this.rec.onstop = () => {
        this.stream.getTracks().forEach((t) => t.stop());
        this.ctx.close().catch(() => {});
        resolve(new Blob(this.chunks, { type: (this.rec.mimeType || 'audio/webm').split(';')[0] }));
      };
      this.rec.stop();
    });
  }
}
