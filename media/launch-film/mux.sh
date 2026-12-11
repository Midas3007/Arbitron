#!/usr/bin/env bash
# Muxes the score into each picture, normalised to -16 LUFS / -1.5 dBTP (two-pass loudnorm), AAC.
set -euo pipefail
cd "$(dirname "$0")/out"
m=$(ffmpeg -hide_banner -i score.wav -af loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json -f null - 2>&1 | sed -n '/^{/,/^}/p')
get() { echo "$m" | python3 -c "import json,sys; print(json.load(sys.stdin)['$1'])"; }
ffmpeg -y -loglevel error -i score.wav -af "loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=$(get input_i):measured_TP=$(get input_tp):measured_LRA=$(get input_lra):measured_thresh=$(get input_thresh):offset=$(get target_offset):linear=true,aresample=48000" -c:a pcm_s24le score-norm.wav
for a in wide tall; do
  ffmpeg -y -loglevel error -i "picture-$a.mp4" -i score-norm.wav -map 0:v -map 1:a -c:v copy -c:a aac -b:a 256k -ar 48000 -shortest -movflags +faststart "arbitron-launch-$a.mp4"
done
ffmpeg -hide_banner -i arbitron-launch-wide.mp4 -af ebur128=peak=true -f null - 2>&1 | grep -E "I:|Peak:"
