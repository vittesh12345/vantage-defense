"""Assemble the demo from the composed scene clips, the narration and the
overlays, and export video, voiceover and subtitles.

usage: python edit.py WORK_DIR full|short OUT_BASENAME [--audio-only]

WORK_DIR holds rec/<scene>/timeline.json (marks), clips/<scene>.mp4 (from
compose.py), vo/ (from narrate.py), ov/ (from overlays.cjs) and
work/music.wav (from music.py).

The cut is built from the recorder's marks: each narration line is placed
on the moment in the recording that it describes (the act changes of the
guided story are the engine's own events). Shots are only trimmed and
crossfaded; no frame is repeated, slowed or interpolated. Writes
OUT_BASENAME.mp4 (H.264 High, 1920x1080, 60 fps, AAC 48 kHz),
OUT_BASENAME.srt, OUT_BASENAME-voiceover.wav (narration alone, on the
video's timeline) and OUT_BASENAME-edl.json (what went where)."""
import json, os, subprocess, sys
import numpy as np
from PIL import Image

W, H, FPS, SR = 1920, 1080, 60, 48000
work, which, outbase = sys.argv[1], sys.argv[2], sys.argv[3]
J = lambda *p: os.path.join(work, *p)

marks = {s: json.load(open(J('rec', s, 'timeline.json')))['marks'] for s in ('live', 'guided', 'incidents', 'replay', 'close')}
nframes = {s: len(json.load(open(J('rec', s, 'timeline.json')))['frames']) for s in marks}
M = lambda s, k: marks[s][k] / FPS
END = lambda s: nframes[s] / FPS
narr = json.load(open(J('vo', f'narration-{which}.json')))
NS = {s['id']: s for s in narr['scenes']}

segs, ovs, lines, fades = [], [], [], []
XF = 0.5  # crossfade

def seg(clip, tin, tout, at):
    segs.append({'clip': clip, 'in': round(tin, 4), 'out': round(tout, 4), 'at': round(at, 4)})
    return at + (tout - tin)

def say(sid, at, line=None):
    """place a scene's narration (or one of its lines) at `at`; returns the end"""
    sc = NS[sid]
    ls = sc['lines'] if line is None else [sc['lines'][line]]
    off = ls[0]['start']
    for l in ls:
        lines.append({'scene': sid, 'text': l['text'], 'src': (l['start'], l['end']), 'at': round(at + l['start'] - off, 4)})
    return at + ls[-1]['end'] - off

def ov(name, t0, t1, fade=0.35):
    ovs.append({'png': name, 't0': round(t0, 3), 't1': round(t1, 3), 'fade': fade})

if which == 'full':
    # 1-2 live sky
    t = 0.0
    tl = seg('live', 0, END('live'), t)
    ov('logo', 0.35, 2.7, 0.5)
    fades.append(('in', 0.0, 0.45))
    say('s1-intro', 0.9)
    ov('chip-live', 3.1, 7.6, 0.4)
    say('s2-live', M('live', 's2') + 0.2)
    # 3-7 the guided story
    tg = tl - XF
    te = seg('guided', 0, END('guided'), tg)
    g = lambda k: tg + M('guided', k)
    e3 = say('s3-failure', tg + 0.25)
    e4 = say('s4-radiation', max(e3 + 0.45, g('act2') - 3.3))
    e5 = say('s5-decision', max(e4 + 0.45, g('act3') + 0.25))
    e6 = say('s6-migration', max(e5 + 0.4, g('act4') + 0.2))
    e7 = say('s7-results', max(e6 + 0.4, g('results') + 0.3))
    assert e7 < te - 0.4, ('results narration runs past the shot', e7, te)
    ov('chip-sim', g('g0') + 0.4, g('g0') + 4.9, 0.4)
    ov('chip-rules', g('act3') + 0.3, g('act3') + 4.8, 0.4)
    ov('chip-results', g('results') + 0.1, g('results') + 4.4, 0.4)
    # 8 incident database, then Replay
    ti = te - XF
    e81 = say('s8-moat', ti + 0.35, 0)
    e82 = say('s8-moat', e81 + 0.3, 1)
    cut = max(e82 + 0.3, ti + 0.1)
    ie = seg('incidents', 0, min(END('incidents'), cut - ti + XF), ti)
    ov('chip-db', ti + 0.5, ti + 5.0, 0.4)
    tr = ie - XF
    e83 = say('s8-moat', tr + 0.35, 2)
    re = seg('replay', 0, min(END('replay'), e83 - tr + 0.6 + XF), tr)
    ov('chip-replay', tr + 0.5, tr + 5.0, 0.4)
    # 9 close: globe, to black, end card
    tc = re - XF
    e9 = say('s9-close', tc + 0.45)
    blk = e9 + 0.35
    seg('close', 0, min(END('close'), blk - tc + 1.0), tc)
    fades.append(('out', blk, blk + 0.9))
    ov('end', blk + 1.0, blk + 4.6, 0.6)
    total = blk + 4.6 + 0.2
else:
    # the 60 second cut, from the same recordings
    t = 0.0
    tl = seg('live', 0, M('live', 's2') - 0.5, t)
    ov('logo', 0.35, 2.7, 0.5)
    fades.append(('in', 0.0, 0.45))
    e1 = say('t1-intro', 0.6)
    ov('chip-live', 3.1, 7.2, 0.4)
    # failure: from the click through the start of the storm
    tg = tl - XF
    e3 = say('t3-failure', tg + 0.15)
    g1 = seg('guided', 0, max(M('guided', 'act1') + 0.6, e3 - tg + 0.2 + XF), tg)
    ov('chip-sim', tg + M('guided', 'g0') + 0.4, tg + M('guided', 'g0') + 4.9, 0.4)
    # decision
    a3 = M('guided', 'act3') - 0.2
    t5 = g1 - XF
    e5 = say('t5-decision', t5 + 0.25)
    g2 = seg('guided', a3, a3 + (e5 - t5) + 0.3 + XF, t5)
    ov('chip-rules', t5 + 0.4, t5 + 4.6, 0.4)
    # transfer
    a4 = M('guided', 'act4') + 1.2
    t6 = g2 - XF
    e6 = say('t6-migration', t6 + 0.3)
    g3 = seg('guided', a4, a4 + (e6 - t6) + 0.3 + XF, t6)
    # results
    a5 = M('guided', 'results') - 0.3
    t7 = g3 - XF
    e7 = say('t7-results', t7 + 0.35)
    g4 = seg('guided', a5, min(END('guided'), a5 + (e7 - t7) + 0.25 + XF), t7)
    ov('chip-results', t7 + 0.4, t7 + 4.4, 0.4)
    # close
    tc = g4 - XF
    e9 = say('t9-close', tc + 0.4)
    blk = e9 + 0.2
    seg('close', 0, min(END('close'), blk - tc + 1.0), tc)
    fades.append(('out', blk, blk + 0.8))
    ov('end', blk + 0.85, blk + 2.75, 0.45)
    total = blk + 2.75 + 0.1

total = round(total, 3)
N = int(round(total * FPS))
print(f'{which}: {total:.2f} s, {N} frames, {len(segs)} shots, {len(lines)} narration lines')

# ---------------- video ----------------
class Reader:
    def __init__(self, s):
        self.s = s
        self.p = subprocess.Popen(['ffmpeg', '-v', 'error', '-ss', str(s['in']), '-i', J('clips', s['clip'] + '.mp4'), '-t', str(s['out'] - s['in']),
                                   '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], stdout=subprocess.PIPE)
        self.last = None
    def read(self):
        b = self.p.stdout.read(W * H * 3)
        if len(b) == W * H * 3: self.last = np.frombuffer(b, np.uint8).reshape(H, W, 3)
        return self.last
    def close(self):
        self.p.stdout.close(); self.p.wait()

ovimg = {}
def ovl(name):
    if name not in ovimg:
        a = np.asarray(Image.open(J('ov', name + '.png')).convert('RGBA')).astype(np.float32)
        ovimg[name] = (a[..., :3], a[..., 3:] / 255.0)
    return ovimg[name]

def env(t, t0, t1, f):
    if t < t0 or t > t1: return 0.0
    return max(0.0, min(1.0, (t - t0) / f, (t1 - t) / f))

audio_only = '--audio-only' in sys.argv
enc = None if audio_only else subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-',
                        '-c:v', 'libx264', '-preset', 'slow', '-crf', '15', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.2',
                        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-movflags', '+faststart', J('work', outbase + '-video.mp4')],
                       stdin=subprocess.PIPE)
open_r = {}
for i in (range(0) if audio_only else range(N)):
    t = i / FPS
    layers = []
    for k, s in enumerate(segs):
        dur = s['out'] - s['in']
        if s['at'] - 1e-6 <= t < s['at'] + dur - 1e-6:
            if k not in open_r: open_r[k] = Reader(s)
            fr = open_r[k].read()
            if fr is not None:
                a = min(1.0, (t - s['at']) / XF) if k > 0 else 1.0
                layers.append((fr, a))
        elif k in open_r and t >= s['at'] + dur:
            open_r.pop(k).close()
    if not layers: frame = np.zeros((H, W, 3), np.float32)
    else:
        frame = layers[0][0].astype(np.float32)
        for fr, a in layers[1:]: frame = frame * (1 - a) + fr.astype(np.float32) * a
    for o in ovs:
        a = env(t, o['t0'], o['t1'], o['fade'])
        if a <= 0: continue
        rgb, al = ovl(o['png'])
        if o['png'] == 'logo': frame *= (1 - 0.5 * a)  # dim the globe under the wordmark
        frame = frame * (1 - al * a) + rgb * (al * a)
    for kind, t0, t1 in fades:
        if kind == 'in' and t < t1: frame *= max(0.0, (t - t0) / (t1 - t0))
        if kind == 'out' and t >= t0:
            frame *= max(0.0, 1 - (t - t0) / (t1 - t0))
            for o in ovs:  # the end card sits on black, after the fade
                if o['png'] == 'end' and env(t, o['t0'], o['t1'], o['fade']) > 0:
                    rgb, al = ovl('end'); a = env(t, o['t0'], o['t1'], o['fade'])
                    frame = frame * (1 - al * a) + rgb * (al * a)
    enc.stdin.write(np.clip(frame + 0.5, 0, 255).astype(np.uint8).tobytes())
    if i % 600 == 0: print(f'  video {i}/{N}', flush=True)
for r in open_r.values(): r.close()
if enc: enc.stdin.close(); enc.wait()

# ---------------- audio ----------------
import soundfile as sf
def load48(path):
    a, sr = sf.read(path, dtype='float32')
    if a.ndim > 1: a = a.mean(1)
    if sr != SR:  # resample with ffmpeg's soxr-quality resampler
        p = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-af', 'aresample=48000:resampler=soxr:precision=28', '-f', 'f32le', '-ac', '1', '-'], capture_output=True, check=True)
        a = np.frombuffer(p.stdout, np.float32)
    return a
vo = np.zeros(int(total * SR) + SR, np.float32)
cache = {}
for l in lines:
    if l['scene'] not in cache: cache[l['scene']] = load48(J('vo', l['scene'] + '.wav'))
    src = cache[l['scene']]
    a, b = int(l['src'][0] * SR), int(l['src'][1] * SR)
    at = int(l['at'] * SR)
    seg_ = src[a:b]
    vo[at:at + len(seg_)] += seg_[:max(0, len(vo) - at)]
vo = vo[:int(total * SR)]
vo_path = J('work', outbase + '-vo-raw.wav')
sf.write(vo_path, vo, SR, subtype='FLOAT')
# narration alone, loudness-normalized (two-pass loudnorm)
def loudnorm(inp, outp, I, extra_in=None):
    m = subprocess.run(['ffmpeg', '-hide_banner', '-i', inp, '-af', f'loudnorm=I={I}:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'], capture_output=True, text=True).stderr
    st = json.loads(m[m.rindex('{'):m.rindex('}') + 1])
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', inp, '-af', f"loudnorm=I={I}:TP=-1.5:LRA=11:measured_I={st['input_i']}:measured_TP={st['input_tp']}:measured_LRA={st['input_lra']}:measured_thresh={st['input_thresh']}:offset={st['target_offset']}:linear=true,aresample=48000",
                    '-ar', '48000', '-c:a', 'pcm_s24le', outp], check=True)
vo_out = J(outbase + '-voiceover.wav')
loudnorm(vo_path, vo_out, -16)
# music under it: -24 dB relative, ducked further while the voice speaks
mus = load48(J('work', 'music.wav'))[:len(vo)]
mus = np.pad(mus, (0, max(0, len(vo) - len(mus))))
envl = np.convolve(np.abs(vo), np.ones(SR // 10) / (SR // 10), 'same')
speak = np.clip(envl / 0.01, 0, 1)
k = np.ones(int(0.35 * SR)) / int(0.35 * SR)
speak = np.convolve(speak, k, 'same')
duck = 10 ** ((-6 * speak) / 20)
fo = int(2.5 * SR); duckm = mus * duck
duckm[-fo:] *= np.linspace(1, 0, fo)
vo_n, _ = sf.read(vo_out, dtype='float32')
vo_n = vo_n[:len(duckm)] if vo_n.ndim == 1 else vo_n[:len(duckm)].mean(1)
# music level: set its loudness 22 LU under the narration
def lufs_rough(x):
    x = x[np.abs(x) > 1e-4]
    return 20 * np.log10(np.sqrt(np.mean(x ** 2)) + 1e-9)
g = 10 ** ((lufs_rough(vo_n) - 22 - lufs_rough(duckm)) / 20)
mix = vo_n + duckm[:len(vo_n)] * g
mix_path = J('work', outbase + '-mix-raw.wav')
sf.write(mix_path, np.stack([mix, mix], 1), SR, subtype='FLOAT')
mix_out = J('work', outbase + '-mix.wav')
loudnorm(mix_path, mix_out, -16)
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', J('work', outbase + '-video.mp4'), '-i', mix_out, '-map', '0:v', '-map', '1:a', '-c:v', 'copy',
                '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-shortest', '-movflags', '+faststart', J(outbase + '.mp4')], check=True)

# ---------------- subtitles ----------------
def ts(t):
    ms = int(round(t * 1000)); return f'{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}'
def wrap(text, width=42):
    out, cur = [], ''
    for w in text.split():
        if len(cur) + len(w) + 1 > width and cur: out.append(cur); cur = w
        else: cur = (cur + ' ' + w).strip()
    return out + [cur]
cues = []
for l in lines:
    dur = l['src'][1] - l['src'][0]
    rows = wrap(l['text'])
    chunks = [rows[i:i + 2] for i in range(0, len(rows), 2)]
    n = sum(len(' '.join(c)) for c in chunks)
    t = l['at']
    for c in chunks:
        d = dur * len(' '.join(c)) / n
        cues.append((t, t + d, '\n'.join(c))); t += d
with open(J(outbase + '.srt'), 'w') as f:
    for i, (a, b, txt) in enumerate(cues, 1):
        f.write(f'{i}\n{ts(a)} --> {ts(b - 0.02)}\n{txt}\n\n')
json.dump({'total': total, 'shots': segs, 'overlays': ovs, 'narration': lines, 'fades': fades}, open(J('work', outbase + '-edl.json'), 'w'), indent=1)
print('wrote', J(outbase + '.mp4'), J(outbase + '.srt'), vo_out)
