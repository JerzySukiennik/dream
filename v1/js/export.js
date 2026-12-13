// Dream: saves the film or a single frame exactly as the slab shows it. The film is recorded from the canvas with its sound in real time.

const TYPES = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
let audio = null;

function audioGraph(videos) {
  if (audio) return audio;
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  const tap = ctx.createMediaStreamDestination();
  for (const v of videos) {
    const src = ctx.createMediaElementSource(v);
    src.connect(ctx.destination);
    src.connect(tap);
  }
  audio = { ctx, tap };
  return audio;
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

export function canExport() {
  return Boolean(window.MediaRecorder && HTMLCanvasElement.prototype.captureStream && TYPES.some((t) => MediaRecorder.isTypeSupported(t)));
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

export async function exportFilm(device, player, name, onProgress) {
  const type = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
  const g = audioGraph(player.videos);
  await g.ctx.resume();
  const wasMuted = player.muted;
  player.stop();
  player.setMuted(false);
  device.setPixelWidth(1620);

  const stream = new MediaStream([...device.canvas.captureStream(30).getVideoTracks(), ...g.tap.stream.getAudioTracks()]);
  const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 9000000, audioBitsPerSecond: 160000 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const done = new Promise((resolve) => { rec.onstop = resolve; });
  const tick = setInterval(() => onProgress(Math.max(0, player.total - player.position)), 250);

  try {
    rec.start(500);
    await player.playOnce();
    await new Promise((resolve) => setTimeout(resolve, 180));
    rec.stop();
    await done;
  } finally {
    clearInterval(tick);
    stream.getVideoTracks().forEach((t) => t.stop());
    device.setPixelWidth(null);
    player.setMuted(wasMuted);
  }

  const ext = type.startsWith('video/mp4') ? 'mp4' : 'webm';
  download(new Blob(chunks, { type: type.split(';')[0] }), `${name}.${ext}`);
  return ext;
}
