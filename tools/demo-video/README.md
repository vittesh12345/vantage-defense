# Product demo video

Scripts that record, narrate and edit the Vantage product demo from the real
software. Nothing here is deployed, and none of it changes how the site
behaves for visitors.

## What each script does

| Script | What it does |
| --- | --- |
| `script.json` | The narration, one entry per sentence, for the full cut and the 60 second cut. `say` is a respelling for the voice; subtitles use `text`. |
| `narrate.py` | Speaks the narration with Kokoro (open model, runs locally, free) and writes one WAV per scene plus sentence timings. |
| `prepare-site.sh` | Makes a recording copy of `origin/main`. The copy adds one recording-only switch: with `?capture=1` the Live sky globe keeps a fixed pixel ratio instead of lowering it when frames are slow. |
| `rec-lib.cjs` | The deterministic recorder. The page runs on Playwright's fake clock, and each video frame advances it by 1/60 s, steps CSS animations by the same amount, then takes a 3200x1800 screenshot. The cursor and zoom are logged per frame, not drawn in the page. |
| `record.cjs` | The shot list: `live`, `guided`, `incidents`, `replay` and `close`. Every interaction is a real mouse or keyboard event. |
| `compose.py` | Crops each frame to its zoom rectangle, scales it to 1920x1080, draws the cursor and click rings, and writes a 60 fps clip. |
| `overlays.cjs` | Renders the wordmark, the end card, the provenance labels and the thumbnail in Geist and Geist Mono. |
| `music.py` | Synthesizes an original quiet ambient bed (no samples or stock audio). |
| `edit.py` | Places each narration line on the recording marks it describes, crossfades the shots, adds the labels, mixes the audio, and writes the MP4, SRT and voiceover. |

## Run it

```bash
python3 -m venv .venv && .venv/bin/pip install kokoro-onnx==0.6.1 soundfile pillow numpy
```

The Kokoro model files come from the
[kokoro-onnx model-files-v1.0 release](https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0)
(`kokoro-v1.0.onnx`, `voices-v1.0.bin`).

```bash
.venv/bin/python narrate.py MODEL_DIR WORK/vo full && .venv/bin/python narrate.py MODEL_DIR WORK/vo short
```

```bash
./prepare-site.sh SITE_DIR && (cd SITE_DIR && python3 -m http.server 8822 --bind 127.0.0.1)
```

```bash
cd WORK/rec && node /path/to/record.cjs http://127.0.0.1:8822 . live guided incidents replay close
```

```bash
for s in live guided incidents replay close; do python3 compose.py WORK/rec/$s WORK/clips/$s.mp4; done
```

```bash
node overlays.cjs WORK/ov && .venv/bin/python music.py WORK/work/music.wav 130
```

```bash
.venv/bin/python edit.py WORK full Vantage_Product_Demo && .venv/bin/python edit.py WORK short Vantage_Product_Demo_60s
```

Recording runs at about 0.3 to 0.5 s of wall time per frame with software
WebGL, so the guided scene takes about 40 minutes.

## Rules the scripts keep

- The simulation is never steered. The recorder only clicks, types, scrolls
  and drags as a person would, and chooses how much clock time passes per
  frame. The guided scenario's outcome is the same as an unrecorded run.
- Frames are never duplicated or interpolated: one captured frame is one
  video frame at 60 fps.
- Provenance labels stay on screen: live public data, simulated scenario,
  simulated incident records, and the synthetic Replay sample.
