#!/bin/sh
set -eu
. ./scripts/render-env.sh

# Render injects the public service URL at runtime. Resolve it here instead
# of using a self-referencing Blueprint env-var dependency.
: "${APP_ORIGIN:=${RENDER_EXTERNAL_URL:-http://localhost:3000}}"
export APP_ORIGIN

exec node dist/server.js
