# Plain multi-arch Python image: works on a Raspberry Pi (aarch64) and on x86 boxes (amd64).
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY panel ./panel

# Home Assistant ingress connects on 8099. /data/options.json holds the settings.
EXPOSE 8099
CMD ["uvicorn", "panel.main:app", "--host", "0.0.0.0", "--port", "8099", "--no-access-log"]
