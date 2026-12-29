FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    PORT=8000 DEMO_MODE=1

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
RUN useradd --create-home --user-group --uid 10001 voiceapp \
    && mkdir -p /app/.model-cache \
    && chown voiceapp:voiceapp /app/.model-cache
USER voiceapp
ARG WHISPER_MODEL=base
ENV WHISPER_MODEL=${WHISPER_MODEL} WHISPER_CPU_THREADS=1
RUN python -c "import os; from faster_whisper.utils import download_model; download_model(os.environ['WHISPER_MODEL'], cache_dir='/app/.model-cache')"

COPY app.py notion_mcp.py ./
COPY static/ ./static/

EXPOSE 8000
CMD ["sh", "-c", "exec uvicorn app:app --host 0.0.0.0 --port \"$PORT\""]
