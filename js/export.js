// Dream: saves the film or a single frame exactly as the slab shows it. The film is recorded from the canvas with its sound in real time.

const TYPES = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
let audio = null;

function audioGraph(video) {
  if (audio) return audio;
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  const src = ctx.createMediaElementSource(video);
  const tap = ctx.createMediaStreamDestination();
  src.connect(ctx.destination);
  src.connect(tap);
  audio = { ctx, tap };
  return audio;
}

export function canExport() {
  return Boolean(window.MediaRecorder && HTMLCanvasElement.prototype.captureStream && TYPES.some((t) => MediaRecorder.isTypeSupported(t)));
}

function download(blob, file) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = file;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

export function saveFrame(device, name) {
  return new Promise((resolve, reject) => {
    device.setPixelWidth(2160);
    device.canvas.toBlob((blob) => {
      if (!blob) { reject(new Error('frame')); return; }
      download(blob, `${name}.jpg`);
      resolve();
    }, 'image/jpeg', 0.94);
    device.setPixelWidth(null);
  });
}

export async function exportFilm(device, video, name, onProgress) {
  const type = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
  const g = audioGraph(video);
  await g.ctx.resume();
  const wasMuted = video.muted;
  video.pause();
  video.loop = false;
  video.muted = false;
  video.currentTime = 0;
  device.setPixelWidth(1620);
  device.show(3, video);

  const stream = new MediaStream([...device.canvas.captureStream(30).getVideoTracks(), ...g.tap.stream.getAudioTracks()]);
  const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 9000000, audioBitsPerSecond: 160000 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const done = new Promise((resolve) => { rec.onstop = resolve; });
  const tick = setInterval(() => onProgress(Math.max(0, (video.duration || 0) - video.currentTime)), 250);

  try {
    rec.start(500);
    await video.play();
    await new Promise((resolve) => video.addEventListener('ended', resolve, { once: true }));
    await new Promise((resolve) => setTimeout(resolve, 180));
    rec.stop();
    await done;
  } finally {
    clearInterval(tick);
    stream.getVideoTracks().forEach((t) => t.stop());
    device.setPixelWidth(null);
    video.loop = true;
    video.muted = wasMuted;
  }

  const ext = type.startsWith('video/mp4') ? 'mp4' : 'webm';
  download(new Blob(chunks, { type: type.split(';')[0] }), `${name}.${ext}`);
  return ext;
}
