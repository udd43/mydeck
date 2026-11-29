#!/bin/zsh
cd "$(dirname "$0")"
echo "LP BAR DJ 콘솔을 시작합니다... (http://localhost:3030)"
(sleep 1 && open "http://localhost:3030") &
node server.js
