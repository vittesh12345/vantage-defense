"""Turn one recorded scene into a 1920x1080, 60 fps clip.

usage: python compose.py SCENE_DIR OUT.mp4 [--from N] [--to N]

Reads SCENE_DIR/f*.jpg (2880x1620 screenshots) and SCENE_DIR/timeline.json
(written by rec-lib.cjs). For every frame it crops the zoom rectangle,
scales it to 1920x1080 and draws the cursor where the recorder put the real
mouse, with a ring on clicks. One output frame per captured frame: nothing
is duplicated or interpolated. The clip is a near-lossless intermediate;
edit.py makes the final encode."""
import json, os, subprocess, sys
from concurrent.futures import ProcessPoolExecutor
from PIL import Image, ImageDraw

OW, OH = 1920, 1080
SS = 4  # cursor supersampling

def cursor_sprite(px):
    """a classic arrow pointer, white with a dark outline, `px` tall"""
    s = px * SS
    pts = [(0, 0), (0, 0.78), (0.2, 0.62), (0.33, 0.93), (0.45, 0.88), (0.32, 0.58), (0.56, 0.58)]
    pts = [(x * s * 0.95 + SS * 2, y * s * 0.95 + SS * 2) for x, y in pts]
    img = Image.new('RGBA', (s + SS * 6, s + SS * 6), (0, 0, 0, 0))
    sh = Image.new('RGBA', img.size, (0, 0, 0, 0))
    ImageDraw.Draw(sh).polygon([(x + SS * 1.5, y + SS * 2) for x, y in pts], fill=(0, 0, 0, 90))
    img = Image.alpha_composite(img, sh)
    d = ImageDraw.Draw(img)
    d.polygon(pts, fill=(255, 255, 255, 255), outline=(10, 12, 16, 255), width=int(SS * 1.6))
    return img.resize((img.width // SS, img.height // SS), Image.LANCZOS)

_sprites = {}
def sprite(px):
    px = int(round(px))
    if px not in _sprites: _sprites[px] = cursor_sprite(px)
    return _sprites[px]

def render(args):
    path, fr, dsf = args
    im = Image.open(path).convert('RGB')
    zx, zy, zw, zh = fr['z']
    box = tuple(int(round(v * dsf)) for v in (zx, zy, zx + zw, zy + zh))
    im = im.crop(box).resize((OW, OH), Image.LANCZOS)
    cx, cy, vis, down = fr['c']
    k = OW / zw  # output px per CSS px
    if vis:
        x, y = (cx - zx) * k, (cy - zy) * k
        if down > 0:
            ring = Image.new('RGBA', (OW, OH), (0, 0, 0, 0))
            r = (10 + (1 - down) * 26) * k / 1.2
            a = int(150 * down)
            ImageDraw.Draw(ring).ellipse((x - r, y - r, x + r, y + r), outline=(255, 255, 255, a), width=max(2, int(2.2 * k / 1.2)))
            im = Image.alpha_composite(im.convert('RGBA'), ring).convert('RGB')
        sp = sprite(21 * k / 1.2)
        im.paste(sp, (int(x - 2), int(y - 2)), sp)
    return im.tobytes()

def main():
    d, out = sys.argv[1], sys.argv[2]
    a0 = int(sys.argv[sys.argv.index('--from') + 1]) if '--from' in sys.argv else 0
    tl = json.load(open(os.path.join(d, 'timeline.json')))
    frames = tl['frames']
    a1 = int(sys.argv[sys.argv.index('--to') + 1]) if '--to' in sys.argv else len(frames)
    jobs = [(os.path.join(d, f'f{i:05d}.jpg'), frames[i], tl['dsf']) for i in range(a0, a1)]
    ff = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{OW}x{OH}', '-r', str(tl['fps']), '-i', '-',
                           '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '8', '-pix_fmt', 'yuv444p', out], stdin=subprocess.PIPE)
    with ProcessPoolExecutor(max_workers=os.cpu_count()) as ex:
        for i, buf in enumerate(ex.map(render, jobs, chunksize=8)):
            ff.stdin.write(buf)
            if i % 300 == 0: print(f'  {i}/{len(jobs)}', flush=True)
    ff.stdin.close(); ff.wait()
    print('wrote', out, len(jobs), 'frames')

if __name__ == '__main__':
    main()
