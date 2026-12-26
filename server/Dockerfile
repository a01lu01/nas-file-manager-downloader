FROM node:24-bookworm-slim AS web-build
WORKDIR /build/web
COPY web/ ./
# A backend-only checkout has no web project. A partial or broken one must fail.
RUN set -eu; \
    if [ -f package.json ] || [ -f package-lock.json ] || [ -f index.html ]; then \
        npm ci --no-audit --no-fund; \
        npm run build; \
        test -s dist/index.html; \
    else \
        mkdir -p dist; \
    fi

FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY server/requirements.txt /app/server/
RUN python -m pip install --no-cache-dir -r server/requirements.txt && python -m pip check
COPY server/app /app/server/app
COPY --from=web-build /build/web/dist/ /app/web/dist/
USER 65532:65532
EXPOSE 8080
CMD ["python", "-m", "uvicorn", "server.app.main:app", "--host", "0.0.0.0", "--port", "8080", "--no-access-log", "--no-proxy-headers"]
