"""Generate the narration with Kokoro (local, free), one WAV per scene.

usage: python narrate.py MODEL_DIR OUT_DIR [full|short]
MODEL_DIR holds kokoro-v1.0.onnx and voices-v1.0.bin, from
https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0

Each sentence is spoken separately (better prosody, exact subtitle timing),
trimmed, and joined with a short pause. Writes OUT_DIR/<scene id>.wav
(24 kHz mono PCM16) and OUT_DIR/narration-<set>.json holding each scene's
duration, words per minute and per-sentence start and end in seconds."""
import json, sys, os
import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro

here = os.path.dirname(os.path.abspath(__file__))
model_dir, out = sys.argv[1], sys.argv[2]
which = sys.argv[3] if len(sys.argv) > 3 else 'full'
os.makedirs(out, exist_ok=True)
cfg = json.load(open(os.path.join(here, 'script.json')))
v = cfg['voice']
k = Kokoro(os.path.join(model_dir, 'kokoro-v1.0.onnx'), os.path.join(model_dir, 'voices-v1.0.bin'))
style = sum(k.get_voice_style(name) * w for name, w in v['blend'].items())

def trim(a, sr, thresh=0.004, pad=0.05):
    idx = np.where(np.abs(a) > thresh)[0]
    if not len(idx): return a
    s, e = max(0, idx[0] - int(pad * sr)), min(len(a), idx[-1] + int(pad * sr))
    return a[s:e]

meta = []
for sc in cfg[which]:
    parts, lines, t = [], [], 0.0
    for i, ln in enumerate(sc['lines']):
        a, sr = k.create(ln.get('say', ln['text']), voice=style, speed=v['speed'], lang=v['lang'])
        a = trim(a.astype(np.float32), sr)
        if i:
            parts.append(np.zeros(int(v['sentenceGap'] * sr), np.float32)); t += v['sentenceGap']
        lines.append({'text': ln['text'], 'start': round(t, 3), 'end': round(t + len(a) / sr, 3)})
        parts.append(a); t += len(a) / sr
    audio = np.concatenate(parts)
    sf.write(os.path.join(out, sc['id'] + '.wav'), audio, sr, subtype='PCM_16')
    words = sum(len(l['text'].split()) for l in lines)
    spoken = sum(l['end'] - l['start'] for l in lines)
    meta.append({'id': sc['id'], 'sec': round(t, 3), 'wpm': round(words / t * 60), 'lines': lines})
    print(f"{sc['id']:14s} {t:6.2f}s {words:3d} words {words / t * 60:5.0f} wpm ({words / spoken * 60:.0f} spoken)")
json.dump({'sr': sr, 'set': which, 'voice': v, 'scenes': meta}, open(os.path.join(out, f'narration-{which}.json'), 'w'), indent=1)
print('total', round(sum(m['sec'] for m in meta), 1), 's')
