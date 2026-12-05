# Dream: GPU runner. Pulls queued dreams from the API, renders every scene with LTX-2.5 (picture and sound together), joins the scenes and uploads the film and its poster frame.
import os, sys, subprocess, time, json, shutil, traceback, gc, threading, glob, io

API = "__DREAM_API__"
TOKEN = "__RUNNER_TOKEN__"
WIDTH, HEIGHT, FPS = 896, 256, 24
FADE = 12
IDLE_S = 100
MAX_TOTAL_S = 3 * 3600
BASE_REPO = "unsloth/LTX-2.5-FP8"
GGUF_REPO = "unsloth/LTX-2.5-GGUF"
GGUF_FILE = "distilled/ltx-2.5-22b-distilled-UD-Q3_K_XL.gguf"
PARTS = ["scheduler", "tokenizer", "connectors", "vae", "audio_vae", "vocoder"]

T0 = time.time()
state = {"stage": "pip", "id": None, "stop": False}


def log(*a):
    print(f"[{time.time() - T0:7.1f}s]", *a, flush=True)


def sh(c, tail=2000):
    r = subprocess.run(c, shell=True, capture_output=True, text=True)
    out = (r.stdout + r.stderr)[-tail:]
    if out.strip():
        print(out, flush=True)
    return r.returncode


import requests

http = requests.Session()
http.headers["authorization"] = f"Bearer {TOKEN}"


def call(path, body=None, tries=4):
    for i in range(tries):
        try:
            r = http.post(API + path, json=body or {}, timeout=40)
            if r.status_code == 401:
                log("token no longer valid, leaving")
                os._exit(0)
            if r.ok:
                return r.json()
            log("api", path, r.status_code, r.text[:200])
        except Exception as e:
            log("api", path, repr(e)[:200])
        time.sleep(3 + i * 4)
    return {}


def put(path, data, mime, tries=4):
    for i in range(tries):
        try:
            r = http.put(API + path, data=data, headers={"content-type": mime}, timeout=180)
            if r.ok:
                return True
            log("put", path, r.status_code, r.text[:200])
        except Exception as e:
            log("put", path, repr(e)[:200])
        time.sleep(4 + i * 5)
    return False


def set_stage(stage, job=None):
    state["stage"] = stage
    state["id"] = job
    call("/api/runner/progress", {"id": job, "stage": stage}, tries=1)


def heartbeat():
    while not state["stop"]:
        time.sleep(35)
        if state["stop"]:
            return
        try:
            http.post(API + "/api/runner/progress", json={"id": state["id"], "stage": state["stage"]}, timeout=20)
        except Exception:
            pass


call("/api/runner/next", {"stage": "pip", "peek": True})
threading.Thread(target=heartbeat, daemon=True).start()

sh("nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader")
sh("pip install -q -U diffusers transformers accelerate gguf bitsandbytes av hf_transfer huggingface_hub sentencepiece 2>&1 | tail -3")
os.environ["HF_HUB_ENABLE_HF_TRANSFER"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"

import numpy as np
import torch
from PIL import Image
from huggingface_hub import hf_hub_download, snapshot_download

NGPU = torch.cuda.device_count()
if NGPU == 0:
    log("no GPU in this session")
    call("/api/runner/bye")
    sys.exit(0)
DT = torch.bfloat16
GEN_DEV = "cuda:0"
TE_DEV = "cuda:1" if NGPU > 1 else "cuda:0"
ROOT = "/tmp/dream"
BASE = f"{ROOT}/base"
os.makedirs(BASE, exist_ok=True)

set_stage("weights")


def cached(name):
    hits = glob.glob(f"/kaggle/input/**/{name}", recursive=True)
    return sorted(hits, key=len)[0] if hits else None


missing = []
for part in PARTS:
    src = cached(part)
    if src and os.path.isdir(src):
        os.symlink(src, f"{BASE}/{part}")
    else:
        missing.append(f"{part}/*")
for single in ("model_index.json", "transformer/config.json"):
    src = cached(single)
    os.makedirs(os.path.dirname(f"{BASE}/{single}"), exist_ok=True)
    if src:
        shutil.copy(src, f"{BASE}/{single}")
    else:
        missing.append(single)
te_dir = cached("text_encoder_4bit")
if not te_dir:
    missing.append("text_encoder/*")
if missing:
    log("downloading", missing)
    snapshot_download(BASE_REPO, local_dir=BASE, allow_patterns=missing)
gguf = cached(os.path.basename(GGUF_FILE)) or hf_hub_download(GGUF_REPO, GGUF_FILE, local_dir=f"{ROOT}/gguf")
log("weights ready", "cache" if not missing else "partly downloaded")

set_stage("model")
import transformers
from transformers import AutoTokenizer, BitsAndBytesConfig
from diffusers import LTX2Pipeline, LTX2VideoTransformer3DModel, GGUFQuantizationConfig
from diffusers.pipelines.ltx2.utils import DISTILLED_SIGMA_VALUES
from diffusers.utils import encode_video

tok = AutoTokenizer.from_pretrained(f"{BASE}/tokenizer")
encoder = {"pipe": None}


def load_encoder():
    cls = getattr(transformers, "Gemma4UnifiedForConditionalGeneration")
    if te_dir:
        te = cls.from_pretrained(te_dir, device_map={"": TE_DEV}, dtype=DT)
    else:
        te = cls.from_pretrained(
            f"{BASE}/text_encoder",
            quantization_config=BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=DT, bnb_4bit_use_double_quant=True),
            device_map={"": TE_DEV},
            dtype=DT,
        )
    te.eval()
    encoder["pipe"] = LTX2Pipeline.from_pretrained(
        BASE, text_encoder=te, tokenizer=tok, transformer=None, vae=None, audio_vae=None, vocoder=None, connectors=None,
        prompt_enhancer=None, processor=None, duration_head=None, torch_dtype=DT,
    )


def drop_encoder():
    encoder["pipe"] = None
    gc.collect()
    torch.cuda.empty_cache()


def encode(prompts):
    if encoder["pipe"] is None:
        load_encoder()
    out = []
    with torch.no_grad():
        for p in prompts:
            pe, mask, _, _ = encoder["pipe"].encode_prompt(p, do_classifier_free_guidance=False, device=TE_DEV, dtype=DT)
            out.append((pe.to("cpu"), mask.to("cpu")))
    if NGPU == 1:
        drop_encoder()
    return out


if NGPU > 1:
    load_encoder()
transformer = LTX2VideoTransformer3DModel.from_single_file(
    gguf, quantization_config=GGUFQuantizationConfig(compute_dtype=DT), config=BASE, subfolder="transformer", torch_dtype=DT
)
pipe = LTX2Pipeline.from_pretrained(
    BASE, transformer=transformer, text_encoder=None, tokenizer=None, prompt_enhancer=None, processor=None, duration_head=None, torch_dtype=DT
)
pipe.enable_model_cpu_offload(device=GEN_DEV)
pipe.vae.enable_tiling()
RATE = int(pipe.vocoder.config.output_sampling_rate)
log("model ready")


def render_scene(embed, seconds, seed):
    pe, mask = embed
    video, audio = pipe(
        prompt_embeds=pe.to(GEN_DEV),
        prompt_attention_mask=mask.to(GEN_DEV),
        width=WIDTH,
        height=HEIGHT,
        num_frames=int(seconds) * FPS + 1,
        frame_rate=float(FPS),
        sigmas=DISTILLED_SIGMA_VALUES,
        guidance_scale=1.0,
        audio_guidance_scale=1.0,
        generator=torch.Generator("cpu").manual_seed(seed),
        output_type="np",
        return_dict=False,
    )
    frames = np.asarray(video[0], dtype=np.float32)
    sound = audio[0].float().cpu()
    if sound.dim() == 1:
        sound = sound[None]
    want = round(frames.shape[0] / FPS * RATE)
    if sound.shape[-1] < want:
        sound = torch.nn.functional.pad(sound, (0, want - sound.shape[-1]))
    return frames, sound[..., :want]


def join(scenes):
    frames, sound = scenes[0]
    for nxt_frames, nxt_sound in scenes[1:]:
        k = min(FADE, frames.shape[0] // 3, nxt_frames.shape[0] // 3)
        w = np.linspace(0.0, 1.0, k + 2, dtype=np.float32)[1:-1][:, None, None, None]
        mix = frames[-k:] * (1 - w) + nxt_frames[:k] * w
        frames = np.concatenate([frames[:-k], mix, nxt_frames[k:]], axis=0)
        n = round(k / FPS * RATE)
        t = torch.linspace(0.0, 1.0, n)
        cross = sound[..., -n:] * torch.cos(t * 1.5708) + nxt_sound[..., :n] * torch.sin(t * 1.5708)
        sound = torch.cat([sound[..., :-n], cross, nxt_sound[..., n:]], dim=-1)
    a, b = 8, 14
    frames[:a] *= np.linspace(0.0, 1.0, a, dtype=np.float32)[:, None, None, None]
    frames[-b:] *= np.linspace(1.0, 0.0, b, dtype=np.float32)[:, None, None, None]
    na, nb = round(a / FPS * RATE), round(b / FPS * RATE)
    sound[..., :na] *= torch.linspace(0.0, 1.0, na)
    sound[..., -nb:] *= torch.linspace(1.0, 0.0, nb)
    peak = float(sound.abs().max())
    if peak > 0.98:
        sound = sound * (0.98 / peak)
    return frames, sound


def run_job(job):
    jid = job["id"]
    scenes = job["scenes"]
    started = time.time()
    work = f"{ROOT}/job"
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    set_stage("encode", jid)
    embeds = encode([s["prompt"] for s in scenes])
    seed = int.from_bytes(os.urandom(4), "little")
    parts = []
    for i, (scene, embed) in enumerate(zip(scenes, embeds)):
        set_stage(f"scene:{i + 1}/{len(scenes)}", jid)
        t = time.time()
        parts.append(render_scene(embed, max(2, min(8, int(scene.get("seconds", 5)))), seed + i))
        log("scene", i + 1, len(scenes), round(time.time() - t, 1), "s")
        gc.collect()
        torch.cuda.empty_cache()
    set_stage("mix", jid)
    poster_frame = parts[0][0][min(parts[0][0].shape[0] - 1, int(parts[0][0].shape[0] * 0.4))].copy()
    frames, sound = join(parts)
    del parts
    raw = f"{work}/raw.mp4"
    encode_video(frames, fps=float(FPS), audio=sound, audio_sample_rate=RATE, output_path=raw)
    final = f"{work}/film.mp4"
    ok = sh(f'ffmpeg -y -loglevel error -i {raw} -c:v libx264 -preset slow -crf 21 -pix_fmt yuv420p -c:a aac -b:a 128k -movflags +faststart {final}') == 0
    if not ok or not os.path.exists(final):
        final = raw
    if os.path.getsize(final) > 22 * 1024 * 1024:
        small = f"{work}/small.mp4"
        if sh(f'ffmpeg -y -loglevel error -i {final} -c:v libx264 -preset slow -crf 30 -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart {small}') == 0:
            final = small
    buf = io.BytesIO()
    Image.fromarray((np.clip(poster_frame, 0, 1) * 255).round().astype(np.uint8)).save(buf, "JPEG", quality=88)
    set_stage("upload", jid)
    with open(final, "rb") as f:
        data = f.read()
    if not put(f"/api/runner/media/{jid}/poster", buf.getvalue(), "image/jpeg") or not put(f"/api/runner/media/{jid}/video", data, "video/mp4"):
        raise RuntimeError("upload failed")
    call("/api/runner/done", {"id": jid, "seconds": round(frames.shape[0] / FPS, 2), "width": WIDTH, "height": HEIGHT, "bytes": len(data), "took": round(time.time() - started)})
    log("dream", jid, "done in", round(time.time() - started), "s,", round(len(data) / 1e6, 2), "MB")


idle_since = time.time()
while time.time() - T0 < MAX_TOTAL_S:
    state["stage"], state["id"] = "ready", None
    job = call("/api/runner/next", {"stage": "ready"}).get("job")
    if not job:
        if time.time() - idle_since > IDLE_S:
            break
        time.sleep(6)
        continue
    try:
        run_job(job)
    except Exception as e:
        log(traceback.format_exc()[-3000:])
        oom = isinstance(e, torch.cuda.OutOfMemoryError)
        call("/api/runner/done", {"id": job["id"], "error": "Zabrakło pamięci karty graficznej." if oom else "Generowanie się nie udało."})
        gc.collect()
        torch.cuda.empty_cache()
    idle_since = time.time()

state["stop"] = True
call("/api/runner/bye")
log("bye")
