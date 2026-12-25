# Production multi-stage Dockerfile for devops-agent-v2 (linux/amd64)

FROM --platform=$BUILDPLATFORM node:22-alpine AS frontend-builder
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    APP_ENV=production \
    APP_DATA_DIR=/app/data \
    APP_PORT=8000

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates tzdata curl \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir uv

COPY backend/pyproject.toml backend/uv.lock ./backend/
RUN cd /app/backend && uv sync --frozen --no-dev --python 3.12

COPY backend/app ./backend/app
COPY --from=frontend-builder /src/frontend/dist ./frontend/dist
COPY deploy/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh \
    && groupadd -g 10001 devops \
    && useradd -u 10001 -g devops -m -s /usr/sbin/nologin devops \
    && mkdir -p /app/data \
    && chown -R devops:devops /app/data

USER devops
WORKDIR /app/backend
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${APP_PORT:-8000}/api/v2/healthz" >/dev/null || exit 1

ENTRYPOINT ["/app/entrypoint.sh"]
