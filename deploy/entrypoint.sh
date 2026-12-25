#!/bin/sh
set -eu

PORT="${APP_PORT:-8000}"
DATA_DIR="${APP_DATA_DIR:-/app/data}"
mkdir -p "$DATA_DIR"

# Multi-worker is safe only when both MySQL and Redis are configured.
if [ -n "${APP_WORKERS:-}" ]; then
    WORKERS="$APP_WORKERS"
else
    case "${DATABASE_URL:-sqlite}" in
        mysql*)
            if [ -n "${REDIS_URL:-}" ]; then
                WORKERS="2"
            else
                WORKERS="1"
            fi
            ;;
        *)
            WORKERS="1"
            ;;
    esac
fi

echo ">> Starting devops-agent-v2 (env=${APP_ENV:-production}, port=${PORT}, workers=${WORKERS})"
exec /app/backend/.venv/bin/uvicorn app.main:app \
    --host 0.0.0.0 \
    --port "$PORT" \
    --workers "$WORKERS" \
    --proxy-headers \
    --forwarded-allow-ips="${FORWARDED_ALLOW_IPS:-127.0.0.1}"
