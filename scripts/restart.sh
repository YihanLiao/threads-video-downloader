#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
sh scripts/stop.sh
sh scripts/prod.sh
