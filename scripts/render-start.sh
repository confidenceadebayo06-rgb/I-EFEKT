#!/bin/sh
set -eu
. ./scripts/render-env.sh
exec node dist/server.js
