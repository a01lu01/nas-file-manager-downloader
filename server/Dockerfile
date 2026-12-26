FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY server/requirements.txt /app/server/
RUN python -m pip install --no-cache-dir -r server/requirements.txt && python -m pip check
COPY server/app /app/server/app
USER 65532:65532
EXPOSE 8080
CMD ["python", "-m", "uvicorn", "server.app.main:app", "--host", "0.0.0.0", "--port", "8080", "--no-access-log", "--no-proxy-headers"]
