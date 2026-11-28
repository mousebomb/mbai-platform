"""Qwen3-TTS Base：复用平台现有音色卡合成语音。

音色卡就是音色目录里的 <名字>.wav + <名字>.txt，平台会把 voice 参数展开成
--prompt-wav / --prompt-text。Base 不支持情绪指令，因此本脚本只做零样本克隆，
不暴露 instruct；需要情绪控制时使用 CosyVoice3 变体。

用法：
    python qwen3_tts_base.py --models D:\\engines\\qwen3tts\\models \
        --prompt-wav D:\\voices\\heroine.wav --prompt-text "参考音频的逐字文本" \
        --text "要合成的文本" --out output.wav
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser(description="Qwen3-TTS Base 现有音色合成")
    ap.add_argument("--models", required=True, help="模型根目录")
    ap.add_argument("--model", default="Qwen3-TTS-12Hz-1.7B-Base")
    ap.add_argument("--text", required=True, help="待合成文本")
    ap.add_argument("--prompt-wav", required=True, help="参考音频")
    ap.add_argument("--prompt-text", required=True, help="参考音频的逐字文本")
    ap.add_argument("--language", default="Chinese")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    model_dir = Path(args.models) / args.model
    prompt_wav = Path(args.prompt_wav)
    if not model_dir.is_dir():
        print(f"[!!] 模型目录不存在: {model_dir}", file=sys.stderr)
        return 2
    if not prompt_wav.is_file():
        print(f"[!!] 参考音频不存在: {prompt_wav}", file=sys.stderr)
        return 2
    if not args.text.strip() or not args.prompt_text.strip():
        print("[!!] 待合成文本和参考音频逐字文本都不能为空", file=sys.stderr)
        return 2

    import soundfile as sf
    import torch
    from qwen_tts import Qwen3TTSModel

    print(f"[..] 加载 Qwen3-TTS Base: {model_dir}")
    model = Qwen3TTSModel.from_pretrained(
        str(model_dir), device_map="cuda:0", dtype=torch.bfloat16, attn_implementation="sdpa")
    # ICL 模式同时使用参考文本与参考语音码，比只用说话人向量更稳。
    wavs, sr = model.generate_voice_clone(
        text=args.text,
        language=args.language,
        ref_audio=str(prompt_wav),
        ref_text=args.prompt_text,
        x_vector_only_mode=False,
        non_streaming_mode=True,
    )
    if not wavs:
        print("[!!] 模型没有返回音频", file=sys.stderr)
        return 3

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out), wavs[0], sr)
    print(f"[OK] {out}  {len(wavs[0]) / sr:.2f}s  {sr} Hz")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
