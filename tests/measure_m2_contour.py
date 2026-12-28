"""Measure the top-left edge of the browser at 4 s in the supplied M2 recording.

Run with a path to the original 2940x1912 MOV. Coordinates apply to that frame
only. The exponent is fitted to sampled pixels, not an Apple API constant.
"""
import io
import math
import subprocess
import sys

from PIL import Image


def measure(path):
    png = subprocess.check_output([
        "ffmpeg", "-v", "error", "-ss", "4", "-i", path, "-frames:v", "1",
        "-f", "image2pipe", "-c:v", "png", "-"
    ])
    with Image.open(io.BytesIO(png)) as image:
        if image.size != (2940, 1912):
            raise ValueError("Expected the original 2940x1912 recording")
        # In this frame the title bar is charcoal against black.
        offsets = [next(x for x in range(130, 235) if image.getpixel((x, y))[0] > 20) - 146
                   for y in range(66, 108)]

    def error(radius, exponent):
        total = 0
        for row, measured in enumerate(offsets):
            y = max(radius - row - 0.5, 0)
            predicted = radius - (radius**exponent - y**exponent)**(1 / exponent)
            total += (measured - predicted)**2
        return math.sqrt(total / len(offsets))

    rms, r, n = min((error(r, i/100), r, i/100) for r in range(30, 60)
                    for i in range(201, 330))
    print(f"Frame 4s, {len(offsets)} samples, distances in recording pixels")
    print(f"Fit: R={r}, exponent={n:.2f}, RMS horizontal error={rms:.3f}")
    print(f"Previous R=40, exponent=2.70, RMS horizontal error={error(40, 2.7):.3f}")


if __name__ == "__main__":
    measure(sys.argv[1])
