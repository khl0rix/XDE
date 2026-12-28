#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ -f packaging/manage.sh ]]; then cd packaging; fi
sudo bash manage.sh uninstall
systemctl --user daemon-reload || :
