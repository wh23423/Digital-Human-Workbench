"""Local FastAPI server for Breeze TTS 2 GPU inference integrated with Digital Human Workbench."""

from __future__ import annotations

from dataclasses import replace
import gc
import io
import os
import threading
import time
import uuid
from pathlib import Path

_SCRIPT_DIR = Path(__file__).resolve().parent
_DEFAULT_RUNTIME_ROOT = _SCRIPT_DIR.parent
os.environ.setdefault("HF_HOME", str(_DEFAULT_RUNTIME_ROOT / "hf-cache"))

import soundfile as sf
import torch
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from breeze_infer.api import resolve_model_dir
from breeze_infer.runtime import (
    load_runtime,
    resolve_device,
    set_all_seeds,
    update_generation_config_for_breeze,
)
from breeze_infer.templates import get_template, prepare_inputs, select_template_name
from models.fast_streaming import FastBreezeStreamingRuntime, FastStreamingConfig

LOCAL_MODEL_DIR = Path(
    os.environ.get(
        "BREEZE_MODEL_DIR",
        str(_DEFAULT_RUNTIME_ROOT / "models" / "Breeze-TTS-2"),
    )
)
REPO_ID = os.environ.get(
    "BREEZE_MODEL_ID",
    str(LOCAL_MODEL_DIR) if LOCAL_MODEL_DIR.is_dir() else "BreezeBlue/Breeze-TTS-2",
)
MAX_NEW_TOKENS = 1500
MAX_SEQ_LEN = 2048
REPETITION_PENALTY = 1.1

app = FastAPI(title="Breeze TTS 2 Local Workbench Server")

_lock = threading.Lock()
_state = {
    "loading": False,
    "loaded": False,
    "error": None,
    "model_dir": None,
    "tokenizer": None,
    "model": None,
    "audio_tokenizer": None,
    "runtime": None,
    "device": None,
}


def _ensure_loaded() -> None:
    if _state["loaded"] and _state["runtime"] is not None:
        return
    with _lock:
        if _state["loaded"] and _state["runtime"] is not None:
            return
        _state["loading"] = True
        _state["error"] = None
        try:
            model_dir = resolve_model_dir(REPO_ID)
            device = resolve_device()
            tokenizer, model, audio_tokenizer = load_runtime(
                model_dir,
                device=device,
                attn_implementation="eager",
            )
            update_generation_config_for_breeze(model)
            cfg = FastStreamingConfig(
                max_new_tokens=MAX_NEW_TOKENS,
                max_seq_len=MAX_SEQ_LEN,
                repetition_penalty=REPETITION_PENALTY,
            )
            runtime = FastBreezeStreamingRuntime(
                model, audio_tokenizer, cfg, tokenizer=tokenizer
            )
            _state["model_dir"] = str(model_dir)
            _state["tokenizer"] = tokenizer
            _state["model"] = model
            _state["audio_tokenizer"] = audio_tokenizer
            _state["runtime"] = runtime
            _state["device"] = str(device)
            _state["loaded"] = True
        except Exception as exc:
            _state["error"] = str(exc)
            raise
        finally:
            _state["loading"] = False


class SynthesizeRequest(BaseModel):
    text: str = Field(..., min_length=1)
    mode: str = "design"  # design | clone | direction
    instruction: str | None = None
    refAudioPath: str | None = None
    refText: str | None = None
    cfgScale: float = 4.0
    temperature: float = 0.9
    depthTemperature: float = 0.9
    topK: int = 50
    topP: float = 1.0
    repetitionPenalty: float = 1.1
    doSample: bool = True
    maxNewTokens: int = 1500
    seed: int = 42


@app.get("/health")
def health():
    cuda_ok = torch.cuda.is_available()
    vram_used_mb = None
    vram_total_mb = None
    gpu_name = None
    if cuda_ok:
        gpu_name = torch.cuda.get_device_name(0)
        vram_used_mb = round(torch.cuda.memory_allocated(0) / (1024 * 1024))
        vram_total_mb = round(
            torch.cuda.get_device_properties(0).total_memory / (1024 * 1024)
        )

    return {
        "ok": True,
        "modelId": REPO_ID,
        "modelLoaded": _state["loaded"],
        "loading": _state["loading"],
        "error": _state["error"],
        "device": _state["device"] or ("cuda" if cuda_ok else "cpu"),
        "gpuName": gpu_name,
        "vramUsedMb": vram_used_mb,
        "vramTotalMb": vram_total_mb,
    }


@app.post("/load")
def load_model():
    _ensure_loaded()
    return health()


@app.post("/unload")
def unload_model():
    with _lock:
        _state["runtime"] = None
        _state["model"] = None
        _state["tokenizer"] = None
        _state["audio_tokenizer"] = None
        _state["loaded"] = False
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    return health()


@app.post("/shutdown")
def shutdown_server():
    def _exit_soon():
        time.sleep(0.2)
        os._exit(0)

    threading.Thread(target=_exit_soon, daemon=True).start()
    return {"ok": True, "stopping": True}


@app.post("/v1/synthesize")
def synthesize(req: SynthesizeRequest):
    _ensure_loaded()
    t0 = time.perf_counter()

    if req.mode in ("clone", "direction"):
        if not req.refAudioPath or not Path(req.refAudioPath).is_file():
            raise HTTPException(status_code=400, detail="Reference audio file not found")
        if not req.refText or not req.refText.strip():
            raise HTTPException(
                status_code=400, detail="refText is required for clone/direction mode"
            )

    request_id = f"wb-{uuid.uuid4().hex[:10]}"
    breeze_req: dict[str, object] = {
        "id": request_id,
        "text": req.text.strip(),
        "speaker": "S0",
    }

    if req.instruction and req.instruction.strip() and req.mode in ("design", "direction"):
        breeze_req["instruction"] = req.instruction.strip()

    if req.refAudioPath and req.mode in ("clone", "direction"):
        breeze_req["ref_audio_path"] = req.refAudioPath
        breeze_req["ref_text"] = req.refText.strip()

    with _lock:
        runtime: FastBreezeStreamingRuntime = _state["runtime"]
        tokenizer = _state["tokenizer"]
        audio_tokenizer = _state["audio_tokenizer"]
        model = _state["model"]

        template_name = select_template_name(breeze_req)
        # Official templates without negative prompts (ref_clone_tata, tts_plain) MUST use cfg_scale=1.0
        effective_cfg = (
            1.0
            if req.mode == "clone" or template_name in ("ref_clone_tata", "tts_plain")
            else max(1.0, min(8.0, float(req.cfgScale)))
        )

        temp = max(0.0, min(1.5, float(req.temperature)))
        depth_temp = max(0.0, min(1.5, float(req.depthTemperature)))
        top_k = max(0, min(200, int(req.topK)))
        top_p = max(0.1, min(1.0, float(req.topP)))
        rep_penalty = max(1.0, min(1.5, float(req.repetitionPenalty)))
        max_new_tokens = max(125, min(MAX_NEW_TOKENS, int(req.maxNewTokens)))
        do_sample = bool(req.doSample) and temp > 0.0
        depth_do_sample = bool(req.doSample) and depth_temp > 0.0

        update_generation_config_for_breeze(
            model,
            {
                "do_sample": do_sample,
                "temperature": temp if do_sample else 1.0,
                "top_k": top_k,
                "top_p": top_p,
                "depth_decoder_do_sample": depth_do_sample,
                "depth_decoder_temperature": depth_temp if depth_do_sample else 1.0,
                "depth_decoder_top_k": top_k,
                "depth_decoder_top_p": top_p,
                "max_new_tokens": max_new_tokens,
            },
        )
        runtime.config = replace(
            runtime.config,
            max_new_tokens=max_new_tokens,
            repetition_penalty=rep_penalty,
            temperature=None,
            top_k=None,
            top_p=None,
            do_sample=None,
        )

        set_all_seeds(req.seed)
        inputs = prepare_inputs(
            tokenizer,
            audio_tokenizer,
            model,
            [breeze_req],
            get_template(template_name),
            guidance_scale=effective_cfg,
            guidance_scale_ref=None,
            guidance_scale_ins=None,
        )

        buf = io.BytesIO()
        with sf.SoundFile(
            buf,
            mode="w",
            format="WAV",
            samplerate=runtime.sample_rate,
            channels=1,
            subtype="PCM_16",
        ) as wav_out:
            for chunk in runtime.iter_audio_chunks(
                inputs, request_id=request_id, seed=req.seed
            ):
                wav_out.write(chunk.audio)

    elapsed_ms = round((time.perf_counter() - t0) * 1000)
    return Response(
        content=buf.getvalue(),
        media_type="audio/wav",
        headers={
            "X-Inference-Ms": str(elapsed_ms),
            "X-Effective-Cfg": f"{effective_cfg:.2f}",
            "X-Template": template_name,
        },
    )


if __name__ == "__main__":
    port = int(os.environ.get("BREEZE_PORT", "7860"))
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info")
