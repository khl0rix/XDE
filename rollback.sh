#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ -f packaging/manage.sh ]]; then cd packaging; fi
sudo bash manage.sh rollback
systemctl --user daemon-reload || :
