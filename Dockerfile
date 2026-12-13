# expense-backend: Node.js 24 API. Configuration is environment variables only
# (see README); nothing secret is baked into the image.
#
#   docker build --platform linux/amd64 -t <dockerhub-user>/expense-backend:eks-1.2.0 --build-arg APP_REF=eks-1.2.0 .
#
# Ports: 8080 API (PORT), 9101 Prometheus metrics (METRICS_PORT).
FROM node:24.23.0-alpine

ENV NODE_ENV=production
WORKDIR /app

# Dependencies first: this layer is reused while package*.json is unchanged.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

# Git ref shown in expense_backend_build_info and as `version` in every log line.
ARG APP_REF=eks-1.2.0
ENV APP_REF=$APP_REF \
    PORT=8080 \
    METRICS_PORT=9101

# Unprivileged user from the base image. Node is PID 1 and handles SIGTERM
# itself (src/server.js drains in-flight requests for up to 10 s).
USER node
EXPOSE 8080 9101
# src/tracing.js starts OpenTelemetry BEFORE the app loads express, mysql2 and pino,
# so their auto-instrumentation can patch them (configured by OTEL_* env vars).
CMD ["node", "--require", "./src/tracing.js", "src/server.js"]
