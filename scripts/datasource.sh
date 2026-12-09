#!/bin/bash
# Read or set Leaderboard's data-source switch (Script Property SALES_DATA_SOURCE) on the LIVE app.
#   bash scripts/datasource.sh           # read only: prints the current value
#   bash scripts/datasource.sh api       # settled daily sales from gx-api (Cloudflare)
#   bash scripts/datasource.sh sheets    # ROLLBACK: back to GX Core's Sheets cache, no deploy
#   bash scripts/datasource.sh check     # read the switch + ?action=libversion's standings_source
#                                        # ('gx-api@…' once a standings refresh used the api)
# Uses the app's ?action=datasource route (dutchie_proxy.gs), deploy-secret gated. Same tool as
# greencross-sales/scripts/ and greencross-inventory/scripts/; committed so the hub's secret guard
# allows it. EXEC is the deployment id deploy.sh redeploys (it never mints a new one).
cd "$(dirname "$0")/.." || exit 1
EXEC="https://script.google.com/macros/s/AKfycbxXqtL-rKjuzFQkyADWnHGEoM2ZSYp9g4t1J6vhyDTgHcfkEuQocYrN9DXV7_84Masuqg/exec"

case "$1" in
  ""|api|sheets|check) ;;
  *) echo "usage: bash scripts/datasource.sh [api|sheets|check]"; exit 2 ;;
esac
if [ ! -f .gx_deploy_secret ]; then echo "! no .gx_deploy_secret here"; exit 1; fi
SEC=$(tr -d '\n' < .gx_deploy_secret)

# The /exec second hop intermittently serves an HTML error page: retry until the reply is JSON.
fetch() {
  local out=""
  for _ in 1 2 3 4 5; do
    out=$(curl -sL --http1.1 --max-time 25 "$1")
    if printf '%s' "$out" | python3 -c "import json,sys; json.load(sys.stdin)" 2>/dev/null; then
      printf '%s' "$out"; return 0
    fi
    sleep 2
  done
  echo '{"ok":false,"error":"no JSON reply after 5 tries"}'; return 1
}

if [ "$1" = "check" ]; then
  echo "now:  $(fetch "$EXEC?action=datasource&secret=$SEC")"
  echo "lib:  $(fetch "$EXEC?action=libversion")"
  exit 0
fi
if [ -n "$1" ]; then
  echo "set:  $(fetch "$EXEC?action=datasource&set=$1&secret=$SEC")"
fi
echo "now:  $(fetch "$EXEC?action=datasource&secret=$SEC")"
