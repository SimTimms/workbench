#!/usr/bin/env bash
# Runs the ticket console. In a terminal it runs right there.
# Use --window (or launch it without a terminal) to open a new Ptyxis window.
dir="$(dirname "$(readlink -f "$0")")"
if [[ "$1" == "--window" || ! -t 1 ]]; then
  [[ "$1" == "--window" ]] && shift
  exec ptyxis --new-window -T "Ticket console" -- bash -ic "node '$dir/ticket-console.mjs' $*"
fi
exec node "$dir/ticket-console.mjs" "$@"
