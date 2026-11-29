# Browser worker image for Cloud Run and Docker Compose.
# Cloud Run --source uses this root Dockerfile instead of Buildpacks (npm start),
# which previously started the API entrypoint and never listened on PORT=8790.
FROM mcr.microsoft.com/playwright:v1.62.1-noble
WORKDIR /app
ENV NODE_ENV=production \
    WORKER_HOST=0.0.0.0 \
    WORKER_DATA_DIR=/tmp/openmuse-browser-profiles
COPY apps/worker/package.json apps/worker/package-lock.json ./
# Chromium and its OS dependencies come from the Playwright base image.
RUN npm ci --omit=dev --ignore-scripts
COPY --chown=pwuser:pwuser apps/worker/src ./src
RUN mkdir -p /tmp/openmuse-browser-profiles && chown pwuser:pwuser /tmp/openmuse-browser-profiles
USER pwuser
EXPOSE 8790
# The worker reads PORT (default 8790) and WORKER_HOST at startup.
CMD ["node", "--experimental-strip-types", "src/index.ts"]
