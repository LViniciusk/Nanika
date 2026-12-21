# ==========================================
# ESTÁGIO 1: A Fábrica (Compilação)
# ==========================================
FROM ubuntu:24.04 AS builder
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get upgrade -y && apt-get install -y \
    build-essential cmake git pkg-config \
    libpq-dev libpqxx-dev libssl-dev libsodium-dev nlohmann-json3-dev libasio-dev libcurl4-openssl-dev libprotobuf-dev protobuf-compiler

WORKDIR /src
COPY backend/CMakeLists.txt backend/
COPY backend/include/ backend/include/
COPY backend/src/ backend/src/
COPY backend/schema/ backend/schema/
COPY docs/swagger.yaml docs/
COPY docs/swagger-ui/ docs/swagger-ui/
COPY backend/config/disposable_domains.txt config/

# 2. Compila o projeto
WORKDIR /src/backend

RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTS=OFF -DNANIKA_ENABLE_OTEL=ON
RUN cmake --build build --config Release --target savebox_server --parallel "$(nproc)"

# ==========================================
# ESTÁGIO 2: O Servidor (Produção)
# ==========================================
FROM ubuntu:24.04 AS runtime
LABEL org.nanika.nani-format="nani-60-recovery-blake3"
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    libpq5 libssl3 libsodium23 libcurl4 ca-certificates libprotobuf32t64 \
    && rm -rf /var/lib/apt/lists/*

# Remove pacotes desnecessarios para reduzir superficie de ataque
RUN apt-get purge -y --auto-remove gnupg2 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /src/backend/build/savebox_server /app/savebox_server
COPY --from=builder /src/docs /app/docs
COPY --from=builder /src/config /app/config

RUN groupadd \
      --gid 10001 \
      nanika \
 && useradd \
      --uid 10001 \
      --gid 10001 \
      --no-create-home \
      --home-dir /nonexistent \
      --shell /usr/sbin/nologin \
      nanika \
 && install \
      -d \
      -o 10001 \
      -g 10001 \
      -m 0750 \
      /app/nanika_storage
USER 10001:10001
EXPOSE 8080

CMD ["./savebox_server"]
