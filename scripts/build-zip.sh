#!/usr/bin/env bash
# Create a reproducible Violentmonkey backup, using the same Python 3 as the test suite.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
node --check src/youtube-audio-only-orion.user.js
python3 - <<'PY'
import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

source = Path("src/youtube-audio-only-orion.user.js")
script = source.read_bytes()
versions = re.findall(r"^// @version +(\d+\.\d+\.\d+) *$", script.decode(), re.M)
if len(versions) != 1:
    raise SystemExit("Expected one numeric @version in the userscript")
manifest = Path("scripts/violentmonkey.json").read_bytes()
if list(json.loads(manifest)["scripts"]) != [source.name.removesuffix(".user.js")]:
    raise SystemExit("Violentmonkey manifest must match the script name")
out = Path("dist") / f"ytao-orion-v{versions[0]}-violentmonkey.zip"
out.parent.mkdir(exist_ok=True)
entries = {source.name: script, "violentmonkey": manifest}
with TemporaryDirectory(dir=out.parent) as folder:
    archive = Path(folder) / out.name
    with ZipFile(archive, "w") as z:
        for name, data in entries.items():
            # Fixed timestamps keep the build independent of the checkout time and timezone.
            z.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(archive) as z:
        if z.namelist() != list(entries) or any(z.read(k) != v for k, v in entries.items()):
            raise SystemExit("Archive did not match its inputs")
    archive.replace(out)
print(out.resolve())
PY
