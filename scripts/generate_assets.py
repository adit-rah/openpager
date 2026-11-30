"""Regenerates the bundled pager sound and app icon. Run: python3 scripts/generate_assets.py"""
import math, struct, wave, pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent / "ios" / "OpenPager" / "Resources"

def pager_sound(path, rate=44100):
    # Classic two-tone pager chirp: 4 bursts of alternating 2.4 kHz / 1.9 kHz beeps, ~4.5 s total.
    frames = []
    def tone(freq, dur, vol=0.85):
        n = int(rate * dur)
        for i in range(n):
            env = min(1.0, i / (rate * 0.004), (n - i) / (rate * 0.004))  # 4 ms fade to avoid clicks
            frames.append(vol * env * (0.8 * math.sin(2 * math.pi * freq * i / rate) + 0.2 * math.sin(2 * math.pi * freq * 2 * i / rate)))
    def silence(dur):
        frames.extend([0.0] * int(rate * dur))
    for _ in range(4):
        for _ in range(4):
            tone(2400, 0.07); silence(0.02); tone(1900, 0.07); silence(0.02)
        silence(0.45)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, f)) * 32767)) for f in frames))

def app_icon(path, size=1024):
    from PIL import Image, ImageDraw
    img = Image.new("RGB", (size, size))
    d = ImageDraw.Draw(img)
    for y in range(size):  # vertical red-orange gradient
        t = y / size
        d.line([(0, y), (size, y)], fill=(int(235 - 40 * t), int(64 - 30 * t), int(52 - 20 * t)))
    c = size // 2
    # pager body
    w, h = int(size * 0.56), int(size * 0.40)
    d.rounded_rectangle([c - w // 2, c - h // 2 + 60, c + w // 2, c + h // 2 + 60], radius=70, fill=(255, 255, 255))
    sw, sh = int(w * 0.72), int(h * 0.38)
    d.rounded_rectangle([c - sw // 2, c - h // 2 + 110, c + sw // 2, c - h // 2 + 110 + sh], radius=26, fill=(40, 44, 52))
    for i, x in enumerate(range(c - sw // 2 + 40, c + sw // 2 - 40, 70)):
        d.rectangle([x, c - h // 2 + 150, x + 36, c - h // 2 + 110 + sh - 40], fill=(120, 255, 150) if i % 2 == 0 else (90, 200, 120))
    # signal arcs
    for r, width in ((150, 34), (240, 34)):
        box = [c - r, c - h // 2 - r + 40, c + r, c - h // 2 + r + 40]
        d.arc(box, start=215, end=325, fill=(255, 255, 255), width=width)
    img.save(path)

if __name__ == "__main__":
    pager_sound(ROOT / "pager.wav")
    app_icon(ROOT / "Assets.xcassets" / "AppIcon.appiconset" / "AppIcon.png")
    print("ok")
