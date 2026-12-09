#!/usr/bin/env bash
# Starts the ticket hub server if it isn't running, then opens it in its own window.
# Usage: ticket-hub.sh          start and open the window
#        ticket-hub.sh --stop   stop the server
dir="$(dirname "$(readlink -f "$0")")"
port="${TICKET_HUB_PORT:-4317}"
url="http://127.0.0.1:$port"
log="$HOME/.cache/ticket-hub/server.log"
mkdir -p "$(dirname "$log")"

if [[ "$1" == "--stop" ]]; then
  pkill -f "^node $dir/server.mjs" && echo "Stopped."
  exit 0
fi

if ! curl -s -o /dev/null "$url"; then
  nohup node "$dir/server.mjs" >>"$log" 2>&1 &
  for _ in $(seq 1 50); do curl -s -o /dev/null "$url" && break; sleep 0.1; done
fi

if command -v google-chrome >/dev/null; then
  exec google-chrome --app="$url" --class=TicketHub --user-data-dir="$HOME/.cache/ticket-hub/chrome" >/dev/null 2>&1
else
  exec xdg-open "$url"
fi
