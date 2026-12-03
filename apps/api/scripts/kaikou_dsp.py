"""Built-in kaikou DSP processor for Digital Human Workbench.
Implements kaikou/tools/ref_prep.py DSP natively on Windows/Linux/macOS:
  - measure: floor_db, speech_db, snr_db, peak_db, lufs, tail_drop_db, duration_sec
  - clean: DC removal, 70Hz 4th-order highpass, optional WPE dereverb, conditional Wiener denoise (floor > -62 dBFS, max 12dB), clean head/tail trim (0.12s/0.22s), -23 LUFS 48kHz 24-bit WAV
  - stitch: per-sentence loudness leveling (-18 LUFS) + natural pause stitching + unified -23 LUFS blind audition output
"""
import argparse
import json
import math
import sys
from pathlib import Path

import librosa
import numpy as np
import pyloudnorm as pyln
import soundfile as sf
from scipy.ndimage import uniform_filter
from scipy.signal import butter, sosfiltfilt


def frames_db(y: np.ndarray, sr: int, win: float = 0.05) -> np.ndarray:
    hop = max(1, int(win * sr))
    n = max(1, len(y) // hop)
    seg = y[: n * hop].reshape(n, hop)
    return 20.0 * np.log10(np.sqrt(np.mean(seg**2, axis=1)) + 1e-9)


def tail_drop(y: np.ndarray, sr: int) -> float:
    db = frames_db(y, sr, 0.01)
    if len(db) < 20:
        return 0.0
    hi = float(np.percentile(db, 90)) - 12.0
    drops = []
    for i in range(1, len(db) - 13):
        if db[i - 1] >= hi > db[i]:
            drops.append(float(db[i - 1] - db[i : i + 12].min()))
    return round(float(np.median(drops)), 1) if drops else 0.0


def load_mono(path: Path):
    y, sr = sf.read(str(path), dtype="float64", always_2d=True)
    if y.shape[1] > 1:
        rms = np.sqrt((y**2).mean(0))
        c = float(np.corrcoef(y.T)[0, 1]) if rms.min() > 1e-6 else 0.0
        y = y.mean(1) if c > 0.9 else y[:, int(rms.argmax())]
    else:
        y = y[:, 0]
    return y, int(sr)


def measure(y: np.ndarray, sr: int) -> dict:
    db50 = frames_db(y, sr, 0.05)
    floor = float(np.percentile(db50, 10))
    speech = float(np.percentile(db50, 95))
    try:
        lu = float(pyln.Meter(sr).integrated_loudness(y))
    except Exception:
        lu = float("nan")
    peak = 20.0 * math.log10(float(np.abs(y).max()) + 1e-12)
    return {
        "durationSec": round(len(y) / sr, 2),
        "floorDb": round(floor, 1),
        "speechDb": round(speech, 1),
        "snrDb": round(speech - floor, 1),
        "lufs": round(lu, 1) if math.isfinite(lu) else None,
        "peakDb": round(peak, 2),
        "clipped": int((np.abs(y) >= 0.999).sum()),
        "tailDropDb": tail_drop(y, sr),
        "sampleRate": sr,
    }


def dereverb_wpe(y: np.ndarray, sr: int) -> np.ndarray:
    from nara_wpe.utils import istft, stft
    from nara_wpe.wpe import wpe

    k = max(1, round(sr / 16000))
    size, shift = 512 * k, 128 * k
    Y = stft(y[None], size=size, shift=shift).transpose(2, 0, 1)
    Z = wpe(Y, taps=10, delay=3, iterations=3, statistics_mode="full").transpose(1, 2, 0)
    z = istft(Z, size=size, shift=shift)[0]
    return np.pad(z, (0, max(0, len(y) - len(z))))[: len(y)]


def normalize_lufs(y: np.ndarray, sr: int, target_lufs: float = -23.0) -> np.ndarray:
    if len(y) < int(sr * 0.45):
        return y
    try:
        lu = float(pyln.Meter(sr).integrated_loudness(y))
    except Exception:
        return y
    if not math.isfinite(lu):
        return y
    gain = 10.0 ** ((target_lufs - lu) / 20.0)
    peak = float(np.max(np.abs(y))) + 1e-12
    if peak * gain > 0.92:
        gain = 0.92 / peak
    return y * gain


def cmd_clean(args):
    src = Path(args.input)
    dst = Path(args.output)
    dst.parent.mkdir(parents=True, exist_ok=True)

    y, sr = load_mono(src)
    before = measure(y, sr)

    # 1. DC removal + 70Hz highpass
    y = sosfiltfilt(butter(4, 70, "highpass", fs=sr, output="sos"), y - y.mean())

    # 2. Optional WPE dereverb
    wpe_applied = False
    if args.wpe:
        try:
            y = dereverb_wpe(y, sr)
            wpe_applied = True
        except Exception:
            wpe_applied = False

    # 3. Conditional mild Wiener denoise (kaikou rule: only if floor > -62 dBFS, max 12 dB attenuation)
    denoised = False
    if before["floorDb"] > -62.0 and len(y) > sr:
        hop = 512
        db = frames_db(y, sr, hop / sr)
        q = np.argsort(db)[: max(16, int(1.5 * sr / hop))]
        noise = np.concatenate([y[i * hop : (i + 1) * hop] for i in sorted(q)])
        if len(noise) > hop * 2:
            S = librosa.stft(y, n_fft=2048, hop_length=hop)
            prof = np.abs(librosa.stft(noise, n_fft=2048, hop_length=hop)).mean(1, keepdims=True)
            g = np.sqrt(np.clip(1.0 - (1.4 * prof / np.maximum(np.abs(S), 1e-10)) ** 2, 0.0, 1.0))
            g = uniform_filter(np.maximum(g, 10.0 ** (-12.0 / 20.0)), size=(5, 3))
            y = librosa.istft(S * g, hop_length=hop, length=len(y))
            denoised = True

    # 4. Clean head/tail trim leaving 0.12s head and 0.22s clean tail
    db10 = frames_db(y, sr, 0.01)
    thr = max(float(db10.max()) - 38.0, -52.0)
    active = np.where(db10 > thr)[0]
    if len(active) > 0:
        hop = int(0.01 * sr)
        s0 = max(0, active[0] * hop - int(0.12 * sr))
        s1 = min(len(y), (active[-1] + 1) * hop + int(0.22 * sr))
        y = y[s0:s1]

    # 5. Resample to 48kHz & normalize to -23 LUFS
    if sr != 48000:
        y = librosa.resample(y, orig_sr=sr, target_sr=48000)
        sr = 48000
    y = normalize_lufs(y, sr, float(args.lufs))

    sf.write(str(dst), y, sr, subtype="PCM_24")
    after = measure(y, sr)

    warnings = []
    if before["floorDb"] > -42.0:
        warnings.append(f"原始底噪偏高 ({before['floorDb']} dBFS > -42 dBFS)，建议在更安静环境重录或开启 WPE 去混响")
    if before["snrDb"] < 22.0:
        warnings.append(f"信噪比偏低 ({before['snrDb']} dB < 22 dB)，建议靠近麦克风 15–20cm 录制")
    if before["clipped"] > 10:
        warnings.append(f"检测到 {before['clipped']} 处削波爆音，建议略微调低麦克风增益")
    if after["durationSec"] < 5.0:
        warnings.append(f"有效人声偏短 ({after['durationSec']}s)，建议录制 8–18 秒完整句子")

    print(
        json.dumps(
            {
                "ok": True,
                "before": before,
                "after": after,
                "denoised": denoised,
                "wpeApplied": wpe_applied,
                "qualityPass": len(warnings) == 0,
                "warnings": warnings,
            },
            ensure_ascii=False,
        )
    )


def cmd_stitch(args):
    spec = json.loads(Path(args.spec).read_text(encoding="utf-8"))
    segments = []
    target_sr = 24000
    for idx, item in enumerate(spec["lines"]):
        y, sr = load_mono(Path(item["path"]))
        target_sr = sr
        y = sosfiltfilt(butter(4, 70, "highpass", fs=sr, output="sos"), y - y.mean())
        db10 = frames_db(y, sr, 0.01)
        thr = max(float(db10.max()) - 38.0, -52.0)
        act = np.where(db10 > thr)[0]
        if len(act) > 0:
            hop = int(0.01 * sr)
            y = y[max(0, act[0] * hop - int(0.04 * sr)) : min(len(y), (act[-1] + 1) * hop + int(0.06 * sr))]
        y = normalize_lufs(y, sr, -18.0)
        segments.append(y)
        pause_sec = float(item.get("pauseSec", 0.3))
        if idx < len(spec["lines"]) - 1 and pause_sec > 0:
            segments.append(np.zeros(int(pause_sec * sr), dtype="float64"))

    full = np.concatenate(segments) if segments else np.zeros(target_sr, dtype="float64")
    full = np.concatenate([np.zeros(int(0.15 * target_sr)), full, np.zeros(int(0.30 * target_sr))])
    full = normalize_lufs(full, target_sr, -23.0)
    dst = Path(args.output)
    dst.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(dst), full, target_sr, subtype="PCM_16")
    print(json.dumps({"ok": True, "durationSec": round(len(full) / target_sr, 2)}, ensure_ascii=False))


def cmd_check(_args):
    has_wpe = True
    try:
        import nara_wpe  # noqa: F401
    except Exception:
        has_wpe = False
    print(json.dumps({"ok": True, "python": sys.version.split()[0], "wpe": has_wpe}))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_clean = sub.add_parser("clean")
    p_clean.add_argument("--input", required=True)
    p_clean.add_argument("--output", required=True)
    p_clean.add_argument("--lufs", type=float, default=-23.0)
    p_clean.add_argument("--wpe", action="store_true")

    p_stitch = sub.add_parser("stitch")
    p_stitch.add_argument("--spec", required=True)
    p_stitch.add_argument("--output", required=True)

    sub.add_parser("check")

    args = ap.parse_args()
    if args.cmd == "clean":
        cmd_clean(args)
    elif args.cmd == "stitch":
        cmd_stitch(args)
    else:
        cmd_check(args)


if __name__ == "__main__":
    main()
