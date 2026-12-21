"""An original, quiet ambient bed, synthesized from scratch (no samples, no
stock audio, nothing licensed).

usage: python music.py OUT.wav SECONDS [--pulse]

Slow pad chords from detuned sine partials with long attacks, a soft low
pulse, and a synthetic reverb tail (decaying filtered noise convolved with
the dry signal). 48 kHz stereo float. The mix in edit.py keeps it far below
the narration."""
import sys
import numpy as np
import soundfile as sf

SR = 48000
out, dur = sys.argv[1], float(sys.argv[2])
pulse = '--pulse' in sys.argv
rng = np.random.default_rng(7)
n = int(dur * SR)
t = np.arange(n) / SR

def hz(m): return 440.0 * 2 ** ((m - 69) / 12)

# D major-ish, open voicings, one chord per 8 s: Dmaj9, Bm11, Gmaj7(#11), Aadd9 (sus)
chords = [[50, 57, 64, 66, 69, 76], [47, 54, 61, 64, 69, 74], [43, 50, 57, 62, 66, 73], [45, 52, 59, 64, 69, 71]]
bar = 8.0
L = np.zeros(n); R = np.zeros(n)
for ci in range(int(np.ceil(dur / bar)) + 1):
    ch = chords[ci % len(chords)]
    s0 = ci * bar - 1.5  # overlap so chords breathe into each other
    a, b = max(0, int(s0 * SR)), min(n, int((s0 + bar + 3.0) * SR))
    if a >= b: continue
    tt = t[a:b] - s0
    env = np.clip(tt / 2.8, 0, 1) ** 1.5 * np.clip((bar + 3.0 - tt) / 3.0, 0, 1) ** 1.2
    for j, m in enumerate(ch):
        f = hz(m)
        amp = 0.06 / (1 + 0.35 * j) * (0.6 if m > 70 else 1.0)
        for det, pan in ((-0.11, 0.25), (0.0, 0.5), (0.13, 0.75)):
            ph = rng.uniform(0, 2 * np.pi)
            lfo = 1 + 0.002 * np.sin(2 * np.pi * 0.11 * tt + ph)
            w = np.sin(2 * np.pi * (f + det) * tt * lfo + ph) + 0.18 * np.sin(2 * np.pi * 2 * (f + det) * tt + ph)
            L[a:b] += w * amp * env * (1 - pan) / 3
            R[a:b] += w * amp * env * pan / 3

if pulse:  # soft low heartbeat on D, every 2 s, very quiet
    for k in np.arange(0, dur, 2.0):
        a = int(k * SR); b = min(n, a + int(1.2 * SR))
        tt = t[a:b] - k
        w = np.sin(2 * np.pi * hz(38) * tt) * np.exp(-tt * 3.2) * 0.05
        L[a:b] += w; R[a:b] += w

# reverb: convolve with 3.5 s of decaying, lowpassed noise per channel
def ir(seed):
    r = np.random.default_rng(seed).standard_normal(int(3.5 * SR))
    r *= np.exp(-np.arange(len(r)) / SR * 1.8)
    k = np.ones(24) / 24
    return np.convolve(r, k, 'same') * 0.02
def conv(x, h):
    m = len(x) + len(h) - 1
    N = 1 << int(np.ceil(np.log2(m)))
    return np.fft.irfft(np.fft.rfft(x, N) * np.fft.rfft(h, N), N)[:len(x)]
Lw, Rw = conv(L, ir(1)), conv(R, ir(2))
mix = np.stack([0.55 * L + 0.45 * Lw, 0.55 * R + 0.45 * Rw], 1)
# gentle fade in/out, normalize to -18 dBFS peak (edit.py sets the level)
fi, fo = int(2.5 * SR), int(4.0 * SR)
mix[:fi] *= np.linspace(0, 1, fi)[:, None]
mix[-fo:] *= np.linspace(1, 0, fo)[:, None] ** 1.5
mix *= 10 ** (-18 / 20) / np.max(np.abs(mix))
sf.write(out, mix.astype(np.float32), SR, subtype='FLOAT')
print('wrote', out, round(dur, 1), 's')
