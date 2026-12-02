"""The launch film's music bed: a slow synthesized pad and a soft arpeggio in A minor, with a whoosh at each cut.

    python scripts/demo/music.py <out.wav> <seconds> '<json list of cut times>'

Everything is generated here from sine and saw waves (numpy, scipy); the whooshes come from the local procedural SFX
helpers (lemo-opuscar, MIT). It is a bed: quiet, with no beat that would fight the voice.
"""
import json
import sys
from pathlib import Path

import numpy as np
from scipy.io import wavfile
from scipy.signal import butter, sosfilt

sys.path.insert(0, str(Path.home() / "lemo-opuscar" / "core" / "audio"))
import sfx  # noqa: E402

SR = sfx.SR
CHORDS = [  # Am, F, C, G: root, third, fifth, octave (Hz)
    (110.00, 130.81, 164.81, 220.00),
    (87.31, 110.00, 130.81, 174.61),
    (130.81, 164.81, 196.00, 261.63),
    (98.00, 123.47, 146.83, 196.00),
]
BAR = 4.0


def lowpass(x: np.ndarray, hz: float) -> np.ndarray:
    return sosfilt(butter(2, hz, "low", fs=SR, output="sos"), x)


def pad(seconds: float) -> np.ndarray:
    n = int(seconds * SR)
    t = np.arange(n) / SR
    out = np.zeros(n)
    for bar in range(int(np.ceil(seconds / BAR))):
        chord = CHORDS[bar % len(CHORDS)]
        a, b = int(bar * BAR * SR), min(n, int((bar + 1) * BAR * SR + 1.2 * SR))
        seg_t = t[a:b] - bar * BAR
        env = np.minimum(1, seg_t / 1.4) * np.exp(-np.maximum(0, seg_t - BAR) * 2.2)
        voice = np.zeros(b - a)
        for k, f in enumerate(chord):
            for detune in (-0.6, 0.0, 0.7):
                voice += (2 * ((seg_t * (f + detune)) % 1.0) - 1) * (0.5 if k == 0 else 0.32)  # a gentle saw
        out[a:b] += lowpass(voice, 1100.0) * env
    return out / max(1e-9, np.abs(out).max())


def arpeggio(seconds: float) -> np.ndarray:
    n = int(seconds * SR)
    out = np.zeros(n)
    step = 60 / 96 / 2  # eighth notes at 96 bpm
    for k in range(int(seconds / step)):
        chord = CHORDS[int(k * step // BAR) % len(CHORDS)]
        f = chord[[0, 2, 3, 2][k % 4]] * 2
        d = 0.9
        t = np.arange(int(d * SR)) / SR
        note = np.sin(2 * np.pi * f * t) * np.exp(-t / 0.22) + 0.3 * np.sin(2 * np.pi * 2 * f * t) * np.exp(-t / 0.12)
        a = int(k * step * SR)
        b = min(n, a + len(note))
        out[a:b] += note[: b - a] * (0.55 + 0.25 * ((k % 8) == 0))
    return out / max(1e-9, np.abs(out).max())


def main() -> None:
    out_path, seconds, cuts = sys.argv[1], float(sys.argv[2]), json.loads(sys.argv[3])
    mix = 0.9 * pad(seconds) + 0.22 * arpeggio(seconds)
    fade = np.minimum(1, np.arange(len(mix)) / (2.0 * SR)) * np.minimum(1, (len(mix) - np.arange(len(mix))) / (2.5 * SR))
    mix = mix * fade
    for at in [0.0, *cuts]:
        w = sfx.whoosh(0.5, 0.9)
        a = max(0, int((at - 0.25) * SR))
        mix[a : a + len(w)] += 0.5 * w[: max(0, len(mix) - a)]
    mix = 0.5 * mix / max(1e-9, np.abs(mix).max())
    wavfile.write(out_path, SR, (mix * 32767).astype(np.int16))


if __name__ == "__main__":
    main()
