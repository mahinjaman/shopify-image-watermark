# ---- build stage: needs dev dependencies (vite etc.) ----
FROM node:22-alpine AS build
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Production database lives on the mounted /data volume (dev keeps prisma/dev.sqlite).
RUN sed -i 's#url      = "file:dev.sqlite"#url      = "file:/data/watermark.sqlite"#' prisma/schema.prisma \
  && grep -q 'file:/data/watermark.sqlite' prisma/schema.prisma \
  && npx prisma generate \
  && npm run build

# ---- runtime stage ----
FROM node:22-alpine
# openssl: Prisma. font-dejavu + fontconfig: watermark text rendering (without fonts, SVG text is invisible).
RUN apk add --no-cache openssl fontconfig font-dejavu && fc-cache -f
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    WATERMARK_CACHE_DIR=/data/cache \
    WATERMARK_MAX_RENDERS=1
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/build ./build
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
VOLUME ["/data"]
EXPOSE 3000
CMD ["sh", "-c", "mkdir -p /data/cache && npx prisma migrate deploy && npm run start"]
