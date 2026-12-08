FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && \
    apt-get install -y curl && \
    curl -fsSL https://deb.nodesource.com/setup_26.x | bash - && \
    apt-get install -y nodejs postgresql-16 valkey-server && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src/app
COPY package*.json ./
RUN npm install --omit=dev
COPY src/ ./src/
COPY bin/ ./bin/
COPY docker-standalone/entrypoint.sh ./entrypoint.sh

# Pass YHUB_SERVER_CORS_ORIGIN at `docker run` time to allow cross-origin browser access (see
# .env.template). It stays unset here: while unset, cross-origin access is closed.
ENV YHUB_REDIS_URL=redis://localhost:6379 \
    YHUB_REDIS_PREFIX=yhub \
    YHUB_POSTGRES_URL=postgres://yhub:yhub@localhost:5432/yhub \
    PORT=4400

VOLUME /data
EXPOSE 4400

ENTRYPOINT ["./entrypoint.sh"]
