# PixelMart API container image (alternative to the Render Blueprint).
# Build from the repository root: docker build -f apps/api/Dockerfile -t pixelmart-api .
FROM node:24.18.0-bookworm-slim

# Product preview images are hosted on ImgBB; inject IMGBB_API_KEY at runtime.
# Private digital product files remain on local disk under UPLOAD_DIR, so mount
# persistent storage for that directory in any container deployment.
ENV NODE_ENV=production \
    PORT=4000 \
    STORAGE_DRIVER=imgbb

WORKDIR /app

# Install only the API workspace's production dependencies from the lockfile.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --omit=dev --workspace @pixelmart/api --include-workspace-root=false

COPY apps/api apps/api

USER node

EXPOSE 4000

CMD ["node", "apps/api/src/server.js"]
