FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY pdq_service.py .
RUN useradd -r -u 10001 pdq && mkdir -p /data && chown pdq /data
USER pdq
ENV HASHLIST_FILE=/data/pdq-hashes.txt PORT=8000
EXPOSE 8000
CMD ["python", "-I", "pdq_service.py"]
