#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
pid_file=.cache/server.pid

if [ ! -s "$pid_file" ]; then
  echo "沒有由 npm run prod 啟動的背景服務。"
  exit 0
fi

pid=$(cat "$pid_file")
case "$pid" in
  ''|*[!0-9]*|0|1) echo "PID 檔案無效，請先確認 ${pid_file}。" >&2; exit 1 ;;
esac

running() {
  kill -0 "$pid" 2>/dev/null || return 1
  state=$(ps -p "$pid" -o stat= 2>/dev/null) || return 1
  case "$state" in *Z*) return 1 ;; esac
}

if running; then
  command=$(ps -p "$pid" -o command=)
  if [ "$command" != 'node server.js' ] || ! lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | grep -Fxq "n$(pwd -P)"; then
    echo "PID ${pid} 無法確認為此專案的背景服務，未停止任何程序。" >&2
    exit 1
  fi
  kill "$pid"
  elapsed=0
  while running; do
    if [ "$elapsed" -ge 30 ]; then
      echo "等待服務停止逾時，請稍後再試。" >&2
      exit 1
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
fi

if [ "$(cat "$pid_file" 2>/dev/null || true)" = "$pid" ]; then
  rm -f "$pid_file"
fi
echo "背景服務已停止。"
