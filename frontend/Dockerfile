FROM node:22-alpine AS builder

ARG VITE_DEPLOYMENT_MODE=public
ENV VITE_DEPLOYMENT_MODE=$VITE_DEPLOYMENT_MODE

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && if [ "$VITE_DEPLOYMENT_MODE" = public ]; then node scripts/verify-public-bundle.mjs; fi

FROM nginx:1.27-alpine
ARG VITE_DEPLOYMENT_MODE=public
LABEL org.nanika.nani-format="nani-60-recovery-blake3" org.nanika.profile="${VITE_DEPLOYMENT_MODE}"
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --chmod=755 docker-entrypoint.d/15-nanika-upload-origin.sh /docker-entrypoint.d/
RUN sed -i 's/\r$//' /docker-entrypoint.d/15-nanika-upload-origin.sh
COPY --from=builder /app/dist /usr/share/nginx/html
RUN find /usr/share/nginx/html -type f \( -name '*.js' -o -name '*.css' -o -name '*.wasm' -o -name '*.svg' \) -exec gzip -9 -k {} +

EXPOSE 80
