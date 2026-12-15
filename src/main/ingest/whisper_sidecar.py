#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
音视频转写侧车（第 13 期）。

为什么单独一个 Python 脚本，而不是在 Node 里直接跑 Whisper：
- 现有的本地转写引擎（faster-whisper / FunASR / SenseVoice）都是 Python 生态，
  强行在 Node 里重写等于把"可插拔"做反了；
- 主进程只管"起进程、收 JSON、写库"，换引擎时只换这个脚本（或参数），
  应用本身不用动 —— 这就是设置页里"转写引擎可插拔"的落点。

调用方式（由主进程 src/main/ingest/transcribe.ts 拼参数）：
    python whisper_sidecar.py --input <媒体文件> --output <结果 JSON> \
        --model small --device cpu --language auto

输出：
- 进度打到 stdout，每行 `PROGRESS <0~1>`（主进程据此推进进度条）；
- 结果写进 --output 指定的 JSON：
    { "language": "zh", "segments": [{"start": 0.0, "end": 3.2, "text": "..."}], "text": "..." }
- 失败时退出码非 0，错误信息打到 stderr（主进程原样转成任务失败原因）。

环境变量：
- EMBER_HF_ENDPOINT：可选，HuggingFace 镜像（默认走 hf-mirror，国内网络更稳）
- EMBER_WHISPER_COMPUTE_TYPE：可选，默认 int8（CPU 上最省内存）
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time


def log(msg: str) -> None:
    """进度/诊断信息一律走 stderr，stdout 只留给 PROGRESS 行，避免主进程解析串行。"""
    print(msg, file=sys.stderr, flush=True)


def emit_progress(value: float) -> None:
    value = max(0.0, min(1.0, float(value)))
    print(f"PROGRESS {value:.4f}", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="文明火种 · 本地转写侧车（faster-whisper）")
    parser.add_argument("--input", required=True, help="待转写的音频/视频文件")
    parser.add_argument("--output", required=True, help="转写结果 JSON 的输出路径")
    parser.add_argument("--model", default="small", help="模型规格：tiny/base/small/medium/large")
    parser.add_argument("--device", default="cpu", help="算力设备：cpu / cuda")
    parser.add_argument("--language", default="auto", help="语言：auto / zh / en")
    parser.add_argument(
        "--compute-type",
        default=os.environ.get("EMBER_WHISPER_COMPUTE_TYPE", "int8"),
        help="量化精度，CPU 默认 int8",
    )
    args = parser.parse_args()

    # 国内网络直连 HuggingFace 经常超时，默认走镜像；用户可显式覆盖。
    os.environ.setdefault("HF_ENDPOINT", os.environ.get("EMBER_HF_ENDPOINT", "https://hf-mirror.com"))

    try:
        from faster_whisper import WhisperModel
    except Exception as exc:  # noqa: BLE001
        log(f"未安装 faster-whisper：{exc}")
        log("请先执行：python -m pip install faster-whisper")
        return 2

    if not os.path.isfile(args.input):
        log(f"输入文件不存在：{args.input}")
        return 3

    started = time.time()
    log(f"加载模型 {args.model}（{args.device} / {args.compute_type}）……")
    try:
        model = WhisperModel(args.model, device=args.device, compute_type=args.compute_type)
    except Exception as exc:  # noqa: BLE001
        # CUDA 不可用时自动退回 CPU：用户选了显卡但机器没配好，不该整条任务直接失败。
        if args.device == "cuda":
            log(f"CUDA 不可用（{exc}），改用 CPU 重试")
            try:
                model = WhisperModel(args.model, device="cpu", compute_type="int8")
            except Exception as exc2:  # noqa: BLE001
                log(f"模型加载失败：{exc2}")
                return 4
        else:
            log(f"模型加载失败：{exc}")
            return 4

    language = None if args.language in ("", "auto") else args.language
    log("开始转写……")
    try:
        segments_iter, info = model.transcribe(
            args.input,
            language=language,
            vad_filter=True,
            beam_size=1,
        )
    except Exception as exc:  # noqa: BLE001
        log(f"转写启动失败：{exc}")
        return 5

    duration = float(getattr(info, "duration", 0) or 0)
    detected = getattr(info, "language", None) or language or ""
    segments = []
    last_emit = -1.0
    for seg in segments_iter:
        text = (seg.text or "").strip()
        if text:
            segments.append(
                {
                    "start": round(float(seg.start), 2),
                    "end": round(float(seg.end), 2),
                    "text": text,
                }
            )
        if duration > 0:
            p = min(0.99, float(seg.end) / duration)
            # 进度按 1% 粒度上报，避免刷屏
            if p - last_emit >= 0.01:
                last_emit = p
                emit_progress(p)

    raw_text = "\n".join(s["text"] for s in segments)
    result = {
        "language": detected,
        "segments": segments,
        "text": raw_text,
    }
    try:
        with open(args.output, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
    except Exception as exc:  # noqa: BLE001
        log(f"写结果失败：{exc}")
        return 6

    emit_progress(1.0)
    log(f"完成：{len(segments)} 句，用时 {time.time() - started:.1f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
