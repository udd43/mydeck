#!/usr/bin/env python3
import os
import subprocess
import sys
from pathlib import Path

from demucs_mlx import Separator, save_audio


def resolve_ffmpeg() -> str:
    if os.path.exists("/opt/homebrew/bin/ffmpeg"):
        return "/opt/homebrew/bin/ffmpeg"
    if os.path.exists("/usr/local/bin/ffmpeg"):
        return "/usr/local/bin/ffmpeg"
    return "ffmpeg"


def normalize_input_to_wav(in_path: Path, wav_path: Path) -> None:
    subprocess.run(
        [
            resolve_ffmpeg(),
            "-y",
            "-loglevel",
            "error",
            "-i",
            str(in_path),
            "-vn",
            "-ac",
            "2",
            "-ar",
            "44100",
            "-c:a",
            "pcm_s16le",
            str(wav_path),
        ],
        check=True,
    )


def encode_m4a(wav_path: Path, m4a_path: Path) -> None:
    subprocess.run(
        [
            resolve_ffmpeg(),
            "-y",
            "-loglevel",
            "error",
            "-i",
            str(wav_path),
            "-c:a",
            "aac",
            "-b:a",
            "256k",
            str(m4a_path),
        ],
        check=True,
    )
    wav_path.unlink(missing_ok=True)


def main() -> int:
    if len(sys.argv) < 3:
        print("Usage: separate_stems.py <input_audio> <output_dir>", file=sys.stderr)
        return 1

    in_path = Path(sys.argv[1]).resolve()
    out_dir = Path(sys.argv[2]).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    norm_wav = out_dir / "_input_44k.wav"
    sep = None
    try:
        normalize_input_to_wav(in_path, norm_wav)
        sep = Separator(model="htdemucs", shifts=0)
        _, stems = sep.separate_audio_file(norm_wav, return_mx=True)

        vocals = stems["vocals"]
        drums = stems["drums"]
        bass = stems["bass"]
        other = stems["other"]
        instrumental = drums + bass + other

        for name, tensor in (
            ("vocals", vocals),
            ("drums", drums),
            ("bass", bass),
            ("other", other),
            ("instrumental", instrumental),
        ):
            wav_path = out_dir / f"{name}.wav"
            save_audio(tensor, wav_path, samplerate=sep.samplerate)
            encode_m4a(wav_path, out_dir / f"{name}.m4a")
    finally:
        norm_wav.unlink(missing_ok=True)
        if sep is not None:
            sep.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
