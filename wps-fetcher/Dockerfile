FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    WPS_FETCHER_ENV=production \
    WPS_FETCHER_PORT=8090

RUN apt-get -o Acquire::Retries=5 update \
    && (apt-get -o Acquire::Retries=5 install -y --no-install-recommends ca-certificates tzdata curl chromium \
        || apt-get -o Acquire::Retries=5 install -y --no-install-recommends ca-certificates tzdata curl chromium \
        || apt-get -o Acquire::Retries=5 install -y --no-install-recommends ca-certificates tzdata curl chromium) \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir uv

WORKDIR /app

COPY pyproject.toml uv.lock VERSION ./
RUN uv sync --frozen --no-dev --python 3.12 --no-install-project

COPY wps_fetcher_service ./wps_fetcher_service
RUN uv sync --frozen --no-dev --python 3.12 \
    && groupadd --gid 10001 devops \
    && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin devops

USER devops
EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD curl -fsS "http://127.0.0.1:${WPS_FETCHER_PORT:-8090}/healthz" >/dev/null || exit 1

CMD ["sh", "-c", "exec .venv/bin/uvicorn wps_fetcher_service.app:app --host 0.0.0.0 --port \"${WPS_FETCHER_PORT:-8090}\""]
