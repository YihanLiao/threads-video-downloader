#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
mkdir -p .cache

pid_file=.cache/server.pid
log_file=.cache/server.log

if [ -s "$pid_file" ]; then
  pid=$(cat "$pid_file")
  if kill -0 "$pid" 2>/dev/null; then
    echo "已有背景程序執行中（PID: ${pid}），請先確認或停止服務。"
    exit 0
  fi
fi

nohup node server.js > "$log_file" 2>&1 < /dev/null &
pid=$!
echo "$pid" > "$pid_file"

sleep 1
if ! kill -0 "$pid" 2>/dev/null; then
  echo "啟動失敗，請查看 ${log_file}：" >&2
  cat "$log_file" >&2
  exit 1
fi

echo "服務已在背景啟動（PID: ${pid}）"
echo "網址：http://${HOST:-127.0.0.1}:${PORT:-48371}"
echo "執行紀錄：$log_file"
