#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
python3 scripts/render-theme.py --check
for version in 3 4; do
  /usr/bin/python3 - "$version" <<'PY'
import sys, gi
from pathlib import Path
gi.require_version('Gtk',sys.argv[1]+'.0')
from gi.repository import Gtk
for variant in ['light','macos27']:
    path=Path('themes/gtk') / f'gtk{sys.argv[1]}-{variant}.css'
    provider=Gtk.CssProvider()
    errors=[]
    provider.connect('parsing-error', lambda _, section, error: errors.append(error.message))
    provider.load_from_path(str(path))
    if errors: raise SystemExit(f'{path}: {errors}')
    print('PASS',path)
PY
done
