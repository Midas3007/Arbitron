"""Original score for the Arbitron launch film, timed to film.html (50 s).

D minor to D major (dark to sunrise). Warm string pad, a soft plucked ostinato for the machine,
watch ticks inside the eye, low soft hits on camera arrivals, one note per element as it appears,
bells for the logo, an airy choir on the final chord. Everything synthesised; no samples.
Writes out/score.wav (48 kHz, stereo, float). mux.sh normalises it to -16 LUFS.
"""
import os
import numpy as np
from scipy.io import wavfile
from scipy.signal import butter, sosfilt, fftconvolve

SR = 48_000
DUR = 50.0
N = int(SR * DUR)
rng = np.random.default_rng(2026)
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out')

dry = np.zeros((N, 2))
wet_send = np.zeros((N, 2))


def hz(note):
    names = {'C': 0, 'C#': 1, 'Db': 1, 'D': 2, 'D#': 3, 'Eb': 3, 'E': 4, 'F': 5, 'F#': 6, 'Gb': 6, 'G': 7, 'G#': 8, 'Ab': 8, 'A': 9, 'A#': 10, 'Bb': 10, 'B': 11}
    name, octv = note[:-1], int(note[-1])
    return 440.0 * 2 ** ((names[name] + 12 * (octv + 1) - 69) / 12)


def lp(x, f, order=2):
    return sosfilt(butter(order, f, 'low', fs=SR, output='sos'), x, axis=0)


def bp(x, lo, hi, order=2):
    return sosfilt(butter(order, [lo, hi], 'band', fs=SR, output='sos'), x, axis=0)


def place(sig, t0, pan=0.0, gain=1.0, send=0.35):
    """Mixes a mono signal at time t0 (s) with equal-power pan (-1..1)."""
    i0 = int(t0 * SR)
    if i0 >= N:
        return
    sig = sig[: N - i0] * gain
    l, r = np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)
    dry[i0:i0 + len(sig), 0] += sig * l * (1 - send * 0.5)
    dry[i0:i0 + len(sig), 1] += sig * r * (1 - send * 0.5)
    wet_send[i0:i0 + len(sig), 0] += sig * l * send
    wet_send[i0:i0 + len(sig), 1] += sig * r * send


def env(n, a, r, sustain=True):
    t = np.arange(n) / SR
    e = np.minimum(1, t / max(a, 1e-4))
    if r > 0:
        e *= np.minimum(1, (n / SR - t) / r)
    return np.clip(e, 0, 1) ** 1.5


def saw(f, n, detune=0.0):
    t = np.arange(n) / SR
    ph = (f * (1 + detune) * t + rng.random()) % 1.0
    return 2 * ph - 1


# ---------- pad: warm strings, chord by chord ----------
CHORDS = [
    (0.6, 10.9, ['D3', 'A3', 'E4', 'F4'], 1400),
    (10.4, 19.5, ['Bb2', 'F3', 'A3', 'D4'], 1500),
    (19.0, 25.9, ['G2', 'D3', 'F3', 'A3', 'Bb3'], 1500),
    (25.4, 27.9, ['A2', 'E3', 'G3', 'D4'], 1700),
    (27.5, 30.1, ['A2', 'E3', 'G3', 'C#4'], 1700),
    (29.6, 33.5, ['F2', 'C3', 'A3', 'E4'], 1900),
    (33.0, 37.9, ['Bb2', 'G3', 'D4', 'F4'], 1500),
    (37.4, 39.6, ['A2', 'E3', 'D4', 'A4'], 1800),
    (39.3, 41.9, ['A2', 'E3', 'C#4', 'A4'], 2000),
    (41.4, 50.0, ['D2', 'A2', 'F#3', 'A3', 'E4', 'F#4'], 2600),
]
for t0, t1, notes, cut in CHORDS:
    n = int((t1 - t0 + 1.6) * SR)
    for k, nt in enumerate(notes):
        f = hz(nt)
        v = sum(saw(f, n, d) for d in (-0.004, 0.0, 0.0045)) / 3
        v = lp(v, cut * 1.4, 2)
        v = sosfilt(butter(2, 140, 'high', fs=SR, output='sos'), v)
        # slow vibrato via amplitude shimmer
        tt = np.arange(n) / SR
        v *= 1 + 0.06 * np.sin(2 * np.pi * (4.8 + k * 0.3) * tt + k)
        e = env(n, 1.4 if t0 > 1 else 2.2, 1.6)
        g = (0.05 if t0 < 41 else 0.06) * (0.55 if f < 130 else 1.0)
        place(v * e, t0, pan=(k / max(1, len(notes) - 1) - 0.5) * 1.2, gain=g, send=0.55)

# ---------- bass ----------
BASS = [(10.4, 19.3, 'Bb1'), (19.0, 25.6, 'G1'), (25.4, 29.8, 'A1'), (29.6, 33.3, 'F1'), (33.0, 37.7, 'Bb1'), (37.4, 41.6, 'A1'), (41.4, 50.0, 'D1')]
for t0, t1, nt in BASS:
    n = int((t1 - t0 + 1.0) * SR)
    tt = np.arange(n) / SR
    f = hz(nt) * 2
    v = np.sin(2 * np.pi * f * tt) + 0.25 * np.sin(2 * np.pi * 2 * f * tt) + 0.08 * np.sin(2 * np.pi * 3 * f * tt)
    place(v * env(n, 0.8, 1.0), t0, 0.0, 0.045, send=0.12)


# ---------- plucks (Karplus-Strong, soft) ----------
def pluck(f, dur=2.2, bright=0.5):
    n = int(dur * SR)
    p = max(2, int(SR / f))
    buf = lp(rng.uniform(-1, 1, p * 4), 2000 + 4000 * bright, 1)[-p:]
    out = np.zeros(n)
    b = buf.copy()
    decay = 0.996
    for i in range(0, n, p):
        seg = b[: min(p, n - i)]
        out[i:i + len(seg)] = seg
        b = decay * 0.5 * (b + np.roll(b, -1))
    out = lp(out, 1800 + 3000 * bright, 2)
    att = np.minimum(1, np.arange(n) / (0.006 * SR))  # no sharp attacks
    return out * att / (np.max(np.abs(out)) + 1e-9)


# head elements drawing in: one note each, rising through D minor
HEAD_NOTES = [(2.9, 'A4'), (3.2, 'D4'), (3.6, 'F4'), (4.1, 'E4'), (4.5, 'A4'), (4.9, 'C5'), (5.4, 'D5'), (5.8, 'F5'),
              (6.1, 'A4'), (6.3, 'E5'), (6.55, 'D5'), (6.8, 'A5'), (7.05, 'F5')]
for i, (t0, nt) in enumerate(HEAD_NOTES):
    place(pluck(hz(nt), 2.4, 0.35), t0, pan=np.sin(i * 1.7) * 0.6, gain=0.16, send=0.5)

# ---------- ostinato: the machine (13.0 - 37.4), eighth notes at 100 bpm ----------
OST = [(13.0, 19.0, ['Bb4', 'F4', 'A4', 'D5'], 0.07), (19.0, 25.4, ['G4', 'D5', 'F4', 'Bb4'], 0.08),
       (25.4, 27.5, ['A4', 'E5', 'G4', 'D5'], 0.10), (27.5, 29.6, ['A4', 'E5', 'G4', 'C#5'], 0.11),
       (29.6, 33.0, ['F4', 'C5', 'A4', 'E5'], 0.09), (33.0, 37.4, ['Bb4', 'F5', 'D5', 'G4'], 0.07)]
step = 0.3
for t0, t1, pat, g in OST:
    k = 0
    t = t0
    while t < t1 - 0.05:
        nt = pat[k % len(pat)]
        accent = 1.0 if k % 4 == 0 else 0.7
        place(pluck(hz(nt), 1.2, 0.5), t, pan=(-0.45 if k % 2 else 0.45), gain=g * accent * 1.7, send=0.45)
        k += 1
        t += step


# ---------- watch ticks inside the eye ----------
def tick():
    n = int(0.03 * SR)
    v = bp(rng.uniform(-1, 1, n), 1800, 3600) * np.exp(-np.arange(n) / (0.004 * SR))
    return v / (np.max(np.abs(v)) + 1e-9)


for t0, t1 in [(13.2, 19.0), (35.0, 37.4)]:
    t, k = t0, 0
    while t < t1:
        place(tick(), t, pan=-0.3 if k % 2 else 0.3, gain=0.05 if k % 2 else 0.035, send=0.3)
        t += 0.25
        k += 1


# ---------- soft low hits on camera arrivals ----------
def hit(f0=55.0):
    n = int(2.5 * SR)
    tt = np.arange(n) / SR
    f = f0 * (1 + 0.6 * np.exp(-tt / 0.05))
    v = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-tt / 0.7)
    v += lp(rng.uniform(-1, 1, n), 300, 2) * np.exp(-tt / 0.08) * 0.6
    return v * np.minimum(1, tt / 0.01)


for t0, f in [(13.0, 58.3), (21.4, 49.0), (34.9, 58.3), (41.4, 36.7)]:
    place(hit(f), t0, 0.0, 0.24, send=0.35)


# ---------- swells into the dives and the closing line ----------
def swell(dur):
    n = int(dur * SR)
    tt = np.arange(n) / SR
    v = rng.uniform(-1, 1, n)
    v = lp(bp(v, 300, 5000), 2500, 2)
    return v * (tt / dur) ** 2.5


for t_end, dur, g in [(13.0, 2.4, 0.11), (21.4, 2.3, 0.11), (41.4, 3.6, 0.14)]:
    place(swell(dur), t_end - dur, 0.0, g, send=0.6)


# ---------- bells: market events and the logo, one per part ----------
def bell(f, dur=3.0):
    n = int(dur * SR)
    tt = np.arange(n) / SR
    mod = np.sin(2 * np.pi * f * 3.5 * tt) * 1.2 * np.exp(-tt / 0.6)
    v = np.sin(2 * np.pi * f * tt + mod) * np.exp(-tt / 1.2)
    v += 0.3 * np.sin(2 * np.pi * f * 2 * tt) * np.exp(-tt / 0.5)
    return v * np.minimum(1, tt / 0.004)


MARKET = [(20.8, 'D5'), (21.0, 'A4'), (24.9, 'D6'), (25.4, 'A5'), (30.6, 'F#5'), (30.75, 'A5'), (30.9, 'D6'),
          (35.0, 'Bb3'), (35.7, 'D5'), (36.3, 'A5'), (37.5, 'D6')]
for t0, nt in MARKET:
    place(bell(hz(nt)), t0, pan=rng.uniform(-0.5, 0.5), gain=0.12, send=0.6)

st, sp = 39.3, 0.24
LOGO = [(st + 0.1 * sp, 'D5'), (st + 0.45 * sp, 'A5'), (st + 1.3 * sp, 'F#5'), (st + 2.1 * sp, 'B5'), (st + 2.45 * sp, 'D6'),
        (st + 2.8 * sp, 'E6'), (st + 3.2 * sp, 'A5'), (st + 3.6 * sp, 'F#6'), (st + 4.0 * sp, 'D6'), (st + 4.4 * sp, 'A6'),
        (st + 4.6 * sp, 'E6'), (st + 5.0 * sp, 'F#6'), (st + 5.4 * sp, 'A6'), (st + 5.8 * sp, 'D7')]
for i, (t0, nt) in enumerate(LOGO):
    place(bell(hz(nt), 2.5), t0, pan=np.sin(i * 1.3) * 0.7, gain=0.08, send=0.65)
# wordmark letters: soft plucks, one per letter
for i in range(8):
    nt = ['D5', 'E5', 'F#5', 'A5', 'B5', 'D6', 'E6', 'F#6'][i]
    place(pluck(hz(nt), 1.6, 0.3), 42.5 + i * 1.3 / 8, pan=-0.6 + i * 0.17, gain=0.1, send=0.55)


# ---------- choir on the final chord ----------
def choir(f, n):
    tt = np.arange(n) / SR
    v = sum(saw(f, n, d) for d in (-0.006, 0.0, 0.006)) / 3
    v = 0.6 * bp(v, 600, 900) + 0.4 * bp(v, 1050, 1350) + 0.2 * bp(v, 2400, 2800)
    return v * (1 + 0.05 * np.sin(2 * np.pi * 5.2 * tt))


for k, nt in enumerate(['A4', 'D5', 'F#5', 'A5']):
    n = int(8.6 * SR)
    place(choir(hz(nt), n) * env(n, 2.0, 3.0), 41.4, pan=(k - 1.5) * 0.4, gain=0.28, send=0.8)

# ---------- reverb (synthetic hall) and master ----------
irn = int(3.4 * SR)
tt = np.arange(irn) / SR
ir = np.stack([lp(rng.uniform(-1, 1, irn), 5000, 1) * np.exp(-tt / 0.55) for _ in range(2)], axis=1)
ir[: int(0.02 * SR)] *= np.linspace(0, 1, int(0.02 * SR))[:, None]
wet = np.stack([fftconvolve(wet_send[:, c], ir[:, c])[:N] for c in range(2)], axis=1)
wet /= np.max(np.abs(wet)) + 1e-9
mix = dry / (np.max(np.abs(dry)) + 1e-9) + 0.55 * wet
mix = lp(mix, 11000, 2)
# gentle fade at the end, with the picture
fade = np.ones(N)
fi = int(48.6 * SR)
fade[fi:] = np.linspace(1, 0, N - fi) ** 1.5
fade[: int(0.3 * SR)] = np.linspace(0, 1, int(0.3 * SR))
mix *= fade[:, None]
mix = np.tanh(mix * 1.2) / np.tanh(1.2)
mix *= 0.9 / np.max(np.abs(mix))
os.makedirs(OUT, exist_ok=True)
wavfile.write(os.path.join(OUT, 'score.wav'), SR, mix.astype(np.float32))
print('score.wav written', mix.shape)
