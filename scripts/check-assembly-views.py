"""Visual regression check for a disposable desktop profile. Requires Pillow.

Open a rendered board in 3D, top, assembled, with default lighting and panels closed.
Keep the window visible and use the same size, DPI, GPU and model set on both runs.
Run python scripts/check-assembly-views.py PROFILE OUTPUT [REVIEWED_BASELINE].
Review the first capture before using its folder as a baseline. Keep private captures local.
"""
import base64
import json
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from PIL import Image, ImageChops

profile, output = map(Path, sys.argv[1:3])
baseline = Path(sys.argv[3]) if len(sys.argv) > 3 else None
if baseline and output.resolve() == baseline.resolve():
    raise ValueError("Choose a separate capture directory.")
output.mkdir(parents=True, exist_ok=True)
url = json.loads((profile / "app-bridge.json").read_text())["url"]
if urlsplit(url).hostname != "127.0.0.1" or urlsplit(url).scheme != "http":
    raise ValueError("Expected a local desktop automation bridge.")
token = json.loads((profile / "daemon.json").read_text())["token"]


def request(path, **data):
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    with urlopen(Request(url + path, json.dumps(data).encode(), headers), timeout=20) as res:
        return json.load(res)


def evaluate(code):
    return request("/eval", code=code)["result"]


def click(label):
    found = evaluate("""(() => {
      const button = [...document.querySelectorAll("button")].find(
        b => b.offsetWidth && !b.disabled && (b.ariaLabel === %s || b.innerText.trim() === %s));
      if (!button) return false;
      button.click();
      return true;
    })()""" % (json.dumps(label), json.dumps(label)))
    if not found:
        raise RuntimeError("Missing or disabled control " + label)
    time.sleep(0.65)


def difference(a, b):
    diff = ImageChops.difference(a, b)
    channels = diff.split()
    mask = ImageChops.lighter(ImageChops.lighter(*channels[:2]), channels[2])
    return sum(mask.histogram()[17:]) / (a.width * a.height)


failures = []
previous = None
for name, controls in [
    ("top", ["Top", "Fit view"]),
    ("angled", ["Angled view"]),
    ("zoom", ["Zoom in"]),
    ("bottom", ["Zoom out", "Bottom", "Fit view"]),
    ("bare", ["Bare board"]),
    ("standard", ["Assembled", "Top", "Studio light", "Angled view"]),
    ("readiness", ["Standard light", "Readiness"]),
]:
    for control in controls:
        click(control)
    if evaluate(r"/Loading component models|Updating preview|Preview needs attention/.test(document.body.innerText)"):
        raise RuntimeError("Wait for the model to finish loading.")
    path = output / (name + ".png")
    # Electron can return the prior compositor frame just after a camera move.
    for attempt in range(5):
        path.write_bytes(base64.b64decode(request("/screenshot", format="png", scale=0.7)["base64"]))
        current = Image.open(path).convert("RGB")
        if previous is None or difference(current, previous) >= 0.001:
            break
        time.sleep(0.5)
    if previous and difference(current, previous) < 0.001:
        failures.append(name + " did not change the view")
    previous = current
    if baseline:
        expected = Image.open(baseline / path.name).convert("RGB")
        if current.size != expected.size:
            raise ValueError("Window dimensions changed")
        ratio = difference(current, expected)
        print(name, f"{ratio:.3%} changed")
        if ratio > 0.001:
            failures.append(name + " needs review")
click("Close readiness")
click("Top")
click("Fit view")
if failures:
    sys.exit(", ".join(failures))
