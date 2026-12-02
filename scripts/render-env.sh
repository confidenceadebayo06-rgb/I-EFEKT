#!/bin/sh
set -eu

# Build Prisma's MySQL URL from Render's private-service references.
# URL() safely percent-encodes usernames and passwords.
# TiDB Cloud Starter public endpoints require TLS; Prisma's strict mode
# verifies the server certificate using Node's trusted CA store.
if [ -z "${DATABASE_URL:-}" ]; then
  : "${MYSQL_HOST:?MYSQL_HOST is required}"
  : "${MYSQL_PORT:=3306}"
  : "${MYSQL_DATABASE:?MYSQL_DATABASE is required}"
  : "${MYSQL_USER:?MYSQL_USER is required}"
  : "${MYSQL_PASSWORD:?MYSQL_PASSWORD is required}"

  export DATABASE_URL="$(node --input-type=module -e '
    const url = new URL("mysql://localhost");
    url.hostname = process.env.MYSQL_HOST;
    url.port = process.env.MYSQL_PORT || "3306";
    url.username = process.env.MYSQL_USER;
    url.password = process.env.MYSQL_PASSWORD;
    url.pathname = "/" + process.env.MYSQL_DATABASE;
    url.searchParams.set("connection_limit", "20");
    url.searchParams.set("pool_timeout", "20");
    if (process.env.MYSQL_TLS !== "false") {
      url.searchParams.set("sslaccept", "strict");
    }
    process.stdout.write(url.toString());
  ')"
fi
