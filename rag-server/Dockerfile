FROM python:3.11-slim

WORKDIR /app

# System dependencies for unstructured document processing
RUN apt-get update && apt-get install -y --no-install-recommends \
    libmagic1 \
    poppler-utils \
    tesseract-ocr \
    libreoffice-common \
    && rm -rf /var/lib/apt/lists/*

# DEBT: this image can build nothing from source. There are no development
# headers and no C compiler, so `pip install` below works only as long as
# every pinned package has a wheel for this platform. On 2026-11-29 the CI
# job "Docker RAG Stack" failed exactly once with
#   Error: Please make sure the libxml2 and libxslt development packages
#          are installed
# because pip fell back to an lxml source build. It was a flake, not a code
# defect: the same commit's main push, plus `docker build` on native arm64
# and on --platform linux/amd64, were all green.
#
# Measured the same day with `pip install --no-binary lxml lxml` on
# linux/amd64, one variable changed at a time: with the apt list below the
# build fails on the missing headers; adding libxml2-dev and libxslt1-dev
# moves the failure to `Compile failed: No such file or directory: 'gcc'`.
# Surviving a source fallback therefore needs build-essential as well,
# roughly 200 MB in a production image -- which is why it is not here.
# -> upgrade when a second "Docker RAG Stack" run fails on a source build
#    while the same commit's main push is green: at that point the fallback
#    has stopped being a one-off and the toolchain earns its size.
#
# Install Python dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application code
COPY . .

# Create directories for data persistence
RUN mkdir -p /data/watched /data/models

ENV QDRANT_HOST=qdrant
ENV QDRANT_PORT=6333
ENV RAG_SERVER_HOST=0.0.0.0
ENV RAG_SERVER_PORT=8001
ENV LOG_LEVEL=INFO

EXPOSE 8001

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8001/api/health')" || exit 1

CMD ["python", "main.py"]
