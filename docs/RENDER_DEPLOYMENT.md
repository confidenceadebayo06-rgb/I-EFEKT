# I-EFEKT staging deployment on Render

This is a separate staging stack. It does not connect to, modify, or migrate the existing Railway MySQL database.

## Architecture

- **Web/API:** Docker build from this repository; Fastify serves the UI and API, Socket.IO signalling, and the existing C++20 ranking engine.
- **MySQL 8.4:** Private Render service with a persistent disk mounted at `/var/lib/mysql`.
- **Redis-compatible Key Value:** Private to the Render workspace; used by the rate limiter and Socket.IO Redis adapter.
- **Media:** S3-compatible storage remains intentionally unconfigured until a provider and credentials are approved.
- **Email:** SMTP remains to be configured before email-verification flows can be tested end-to-end.

All services are placed in Frankfurt to keep the application and its private dependencies in one region. The initial Blueprint is for staging only.

## Safety behavior

- The app image starts with `scripts/render-start.sh`, which constructs Prisma's `DATABASE_URL` from private MySQL service references. It does not alter the schema.
- The paid-service pre-deploy hook calls `scripts/render-predeploy.sh`.
- That script waits for MySQL, checks `information_schema.tables`, and runs `prisma db push --skip-generate` only when the target database contains **zero tables**. This is solely the first-time initialization of the newly provisioned, empty Render staging database.
- If any tables already exist, the script skips schema changes. Future schema changes require reviewed, versioned migrations; never use `--accept-data-loss`.
- The existing Railway database is not used as a source or target in this Blueprint. Do not point this new app at Railway until a verified backup and restore plan exists.

## Before provisioning

1. Connect the Render account to GitHub and grant access only to `confidenceadebayo06-rgb/I-EFEKT`.
2. In Render, create a Blueprint from this repository and select branch `safety/recovery-guardrails-20261202`.
3. Review the complete cost estimate before clicking **Apply**. The API and MySQL are configured on Starter plans; the MySQL disk is 10 GB. Redis is configured on its free plan for staging and is non-persistent. These settings are not a production sizing recommendation.
4. Confirm the Blueprint references the expected repository and branch, and that no existing services are being modified.
5. Apply only after reviewing the resource list and monthly estimate.

## Current cost guide

At the published starting rates checked on 2 December 2026:
- API Starter compute: approximately **$7/month**.
- MySQL Starter compute: approximately **$7/month**.
- 10 GB persistent disk: approximately **$2.50/month**.
- Redis free staging plan: **$0/month**, with free-plan limitations.

Indicative starting subtotal: **about $16.50/month**, before taxes, usage, email, media storage, or future upgrades. Render may show different pricing or plan availability in your workspace; the dashboard estimate is authoritative. Do not approve provisioning if the estimate is not acceptable.

## Post-provisioning checklist

1. Confirm MySQL and Redis are healthy and private; confirm MySQL disk is mounted at `/var/lib/mysql`.
2. Confirm the pre-deploy hook reports that it initialized a completely empty database, then confirm `/api/health` returns HTTP 200 and the ranking engine is available.
3. Configure SMTP and verify registration, email verification, password reset, and login.
4. Configure S3-compatible storage before testing photo/video uploads.
5. Test Socket.IO reconnection, messaging, and call signalling.
6. Keep this environment isolated from production data until the recovery plan and restore test are approved.

## Manual rollback

Disable auto-deploys in Render and redeploy the last known-good commit. Do not delete the MySQL service or disk during rollback. Database changes are not automatically reversed by an application rollback.
