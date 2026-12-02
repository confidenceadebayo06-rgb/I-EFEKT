#!/bin/sh
set -eu
. ./scripts/render-env.sh

# Initialize only a confirmed-empty staging database. The guard skips every
# non-empty database and refuses to proceed if readiness cannot be verified.
sh ./scripts/render-predeploy.sh

# Render injects the public service URL at runtime. Resolve it here instead
# of using a self-referencing Blueprint env-var dependency.
: "${APP_ORIGIN:=${RENDER_EXTERNAL_URL:-http://localhost:3000}}"
export APP_ORIGIN

exec node dist/server.js
