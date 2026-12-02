#!/bin/sh
set -eu
. ./scripts/render-env.sh

# Only initialize a completely empty, newly provisioned staging database.
# Never reconcile an existing schema automatically: that requires a reviewed migration.
set +e
node --input-type=module <<'NODE'
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
let status = 1;
for (let attempt = 1; attempt <= 30; attempt += 1) {
  try {
    const rows = await prisma.$queryRaw`SELECT COUNT(*) AS tableCount
      FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'`;
    const count = Number(rows[0]?.tableCount ?? 0);
    if (count === 0) {
      console.log('Fresh empty MySQL database detected; initial schema creation is permitted.');
      status = 10;
    } else {
      console.log(`Existing database schema detected (${count} tables); automatic schema changes are skipped.`);
      status = 0;
    }
    break;
  } catch (error) {
    if (attempt === 30) {
      console.error('Could not verify MySQL readiness after 30 attempts:', error);
      status = 1;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}
await prisma.$disconnect();
process.exit(status);
NODE
check_status=$?
set -e

case "$check_status" in
  0)
    echo "No schema changes needed."
    exit 0
    ;;
  10)
    echo "Applying the initial Prisma schema to the confirmed empty staging database."
    npx prisma db push --skip-generate
    ;;
  *)
    echo "Database safety check failed; refusing to change the schema."
    exit "$check_status"
    ;;
esac
