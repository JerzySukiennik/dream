# Dream: first end-to-end generation test of LTX-2.5 (GGUF transformer, 4-bit text encoder) on Kaggle GPUs
import os, sys, subprocess, time, json, shutil, traceback, gc

T0 = time.time()


def log(*a):
    print(f"[{time.time() - T0:7.1f}s]", *a, flush=True)


def sh(c, tail=2500):
    log("$", c)
    r = subprocess.run(c, shell=True, capture_output=True, text=True)
    print((r.stdout + r.stderr)[-tail:], flush=True)
    return r.returncode


sh("nvidia-smi --query-gpu=index,name,memory.total,memory.free --format=csv")
sh("free -g | head -2; nproc; df -h /kaggle/working /tmp 2>&1 | cat")
sh("pip install -q -U diffusers transformers accelerate gguf bitsandbytes av hf_transfer huggingface_hub sentencepiece 2>&1 | tail -5")
sh("pip list 2>/dev/null | grep -iE '^(torch|diffusers|transformers|accelerate|bitsandbytes|gguf|av|huggingface.hub) '")

os.environ["HF_HUB_ENABLE_HF_TRANSFER"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"

import torch
from huggingface_hub import hf_hub_download, snapshot_download

NGPU = torch.cuda.device_count()
log("gpus", NGPU, [torch.cuda.get_device_name(i) for i in range(NGPU)])

for dt in (torch.float16, torch.bfloat16):
    try:
        a = torch.randn(4096, 4096, device="cuda:0", dtype=dt)
        torch.cuda.synchronize()
        t = time.time()
        for _ in range(20):
            b = a @ a
        torch.cuda.synchronize()
        log("matmul", dt, round((time.time() - t) / 20 * 1000, 1), "ms")
        del a, b
    except Exception as e:
        log("matmul failed", dt, repr(e))
torch.cuda.empty_cache()

free = {}
for d in ("/tmp", "/kaggle/working"):
    free[d] = shutil.disk_usage(d).free / 1e9
log("free GB", free)
ROOT = "/tmp/dream"
BASE = f"{ROOT}/base"
OUT = "/kaggle/working"
CACHE = f"{OUT}/cache"
os.makedirs(BASE, exist_ok=True)
os.makedirs(CACHE, exist_ok=True)

DT = torch.bfloat16
TE_DEV = "cuda:1" if NGPU > 1 else "cuda:0"
GEN_DEV = "cuda:0"

PROMPTS = {
    "horse": "A dark blue horse gallops in slow motion across a wide meadow of glowing red poppies under a pale hazy sky. Soft diffused light, shallow focus, saturated colors bleeding into each other like a half-remembered dream. The camera drifts sideways with the horse. Audio: soft wind, distant muffled hoofbeats, a faint warm hum.",
    "town": "A slow night flight over a small snow-covered town. Deep blue snow, dark pine trees, little houses with glowing orange windows. The camera glides forward low between the rooftops, everything soft, hazy and slightly out of focus like a memory. Audio: muffled wind, faint distant bells, quiet low drone.",
}

result = {"stages": {}}


def stage(name):
    result["stages"][name] = round(time.time() - T0, 1)
    log("STAGE", name)
    with open(f"{OUT}/result.json", "w") as f:
        json.dump(result, f, indent=1)


def vram():
    return {i: round(torch.cuda.max_memory_allocated(i) / 1e9, 2) for i in range(NGPU)}


try:
    t = time.time()
    snapshot_download(
        "unsloth/LTX-2.5-FP8",
        local_dir=BASE,
        allow_patterns=[
            "model_index.json",
            "scheduler/*",
            "tokenizer/*",
            "text_encoder/*",
            "connectors/*",
            "vae/*",
            "audio_vae/*",
            "vocoder/*",
            "duration_head/*",
            "transformer/config.json",
        ],
    )
    result["download_base_s"] = round(time.time() - t, 1)
    sh(f"du -sh {BASE}/* | cat")
    stage("base_downloaded")

    from transformers import AutoTokenizer, BitsAndBytesConfig
    import transformers

    te_cls = getattr(transformers, "Gemma4UnifiedForConditionalGeneration")
    t = time.time()
    te = te_cls.from_pretrained(
        f"{BASE}/text_encoder",
        quantization_config=BitsAndBytesConfig(
            load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=DT, bnb_4bit_use_double_quant=True
        ),
        device_map={"": TE_DEV},
        dtype=DT,
    )
    te.eval()
    result["te_load_s"] = round(time.time() - t, 1)
    result["te_vram"] = vram()
    stage("te_loaded")

    try:
        t = time.time()
        te.save_pretrained(f"{CACHE}/text_encoder_4bit")
        result["te_save_s"] = round(time.time() - t, 1)
        sh(f"du -sh {CACHE}/text_encoder_4bit | cat")
    except Exception:
        result["te_save_error"] = traceback.format_exc()[-1500:]
        log(result["te_save_error"])

    from diffusers import LTX2Pipeline

    tok = AutoTokenizer.from_pretrained(f"{BASE}/tokenizer")
    te_pipe = LTX2Pipeline.from_pretrained(
        BASE,
        text_encoder=te,
        tokenizer=tok,
        transformer=None,
        vae=None,
        audio_vae=None,
        vocoder=None,
        connectors=None,
        prompt_enhancer=None,
        processor=None,
        duration_head=None,
        torch_dtype=DT,
    )
    embeds = {}
    with torch.no_grad():
        for k, p in PROMPTS.items():
            t = time.time()
            pe, pam, _, _ = te_pipe.encode_prompt(p, do_classifier_free_guidance=False, device=TE_DEV, dtype=DT)
            embeds[k] = (pe.to("cpu"), pam.to("cpu"))
            log("encoded", k, tuple(pe.shape), "nan" if torch.isnan(pe.float()).any() else "ok", round(time.time() - t, 1), "s")
    result["te_vram_after"] = vram()
    del te_pipe, te
    gc.collect()
    torch.cuda.empty_cache()
    shutil.rmtree(f"{BASE}/text_encoder", ignore_errors=True)
    stage("prompts_encoded")

    t = time.time()
    gguf = hf_hub_download(
        "unsloth/LTX-2.5-GGUF", "distilled/ltx-2.5-22b-distilled-UD-Q3_K_XL.gguf", local_dir=f"{ROOT}/gguf"
    )
    result["download_gguf_s"] = round(time.time() - t, 1)
    stage("gguf_downloaded")

    from diffusers import LTX2VideoTransformer3DModel, GGUFQuantizationConfig
    from diffusers.pipelines.ltx2.utils import DISTILLED_SIGMA_VALUES
    from diffusers.utils import encode_video

    t = time.time()
    transformer = LTX2VideoTransformer3DModel.from_single_file(
        gguf,
        quantization_config=GGUFQuantizationConfig(compute_dtype=DT),
        config=BASE,
        subfolder="transformer",
        torch_dtype=DT,
    )
    result["transformer_load_s"] = round(time.time() - t, 1)
    stage("transformer_loaded")

    pipe = LTX2Pipeline.from_pretrained(
        BASE,
        transformer=transformer,
        text_encoder=None,
        tokenizer=None,
        prompt_enhancer=None,
        processor=None,
        duration_head=None,
        torch_dtype=DT,
    )
    pipe.enable_model_cpu_offload(device=GEN_DEV)
    pipe.vae.enable_tiling()
    stage("pipe_ready")

    RUNS = [("horse", 512, 224, 49), ("horse", 768, 320, 121), ("town", 768, 320, 121)]
    result["runs"] = []
    for name, w, h, nf in RUNS:
        try:
            for i in range(NGPU):
                torch.cuda.reset_peak_memory_stats(i)
            t = time.time()
            pe, pam = embeds[name]
            video, audio = pipe(
                prompt_embeds=pe.to(GEN_DEV),
                prompt_attention_mask=pam.to(GEN_DEV),
                width=w,
                height=h,
                num_frames=nf,
                frame_rate=24.0,
                sigmas=DISTILLED_SIGMA_VALUES,
                guidance_scale=1.0,
                audio_guidance_scale=1.0,
                generator=torch.Generator("cpu").manual_seed(7),
                output_type="np",
                return_dict=False,
            )
            path = f"{OUT}/{name}_{w}x{h}_{nf}.mp4"
            encode_video(
                video[0],
                fps=24.0,
                audio=audio[0].float().cpu(),
                audio_sample_rate=pipe.vocoder.config.output_sampling_rate,
                output_path=path,
            )
            r = {"name": name, "w": w, "h": h, "frames": nf, "seconds": round(time.time() - t, 1), "vram": vram(), "mb": round(os.path.getsize(path) / 1e6, 2)}
            result["runs"].append(r)
            log("RUN", r)
        except Exception:
            err = traceback.format_exc()[-2500:]
            result["runs"].append({"name": name, "w": w, "h": h, "frames": nf, "error": err})
            log(err)
        stage(f"run_{name}_{w}")

    for sub in ("connectors", "vae", "audio_vae", "vocoder", "scheduler", "tokenizer", "duration_head", "transformer"):
        if os.path.isdir(f"{BASE}/{sub}"):
            shutil.copytree(f"{BASE}/{sub}", f"{CACHE}/{sub}", dirs_exist_ok=True)
    shutil.copy(f"{BASE}/model_index.json", f"{CACHE}/model_index.json")
    sh(f"du -sh {CACHE}/* | cat; du -sh {OUT} | cat")
    stage("cache_saved")
except Exception:
    result["fatal"] = traceback.format_exc()[-3000:]
    log(result["fatal"])
    stage("fatal")

result["total_s"] = round(time.time() - T0, 1)
with open(f"{OUT}/result.json", "w") as f:
    json.dump(result, f, indent=1)
log("DONE", json.dumps(result)[:3000])
