import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Cache for generated watermark images.
 *
 * Development: local filesystem (WATERMARK_CACHE_DIR, default ./.cache/watermarks).
 * Production: implement the same `ImageCacheStore` interface on top of
 * object storage (Cloudflare R2 / S3) and swap it in `getImageCache()`.
 */

export type CachedImage = { body: Buffer; contentType: string };

export interface ImageCacheStore {
  get(shop: string, key: string): Promise<CachedImage | null>;
  set(shop: string, key: string, image: CachedImage): Promise<void>;
  clearShop(shop: string): Promise<void>;
}

const CACHE_DIR = path.resolve(
  process.env.WATERMARK_CACHE_DIR ?? ".cache/watermarks",
);

function shopDir(shop: string) {
  // Hash the shop domain so it is always a safe directory name.
  return path.join(
    CACHE_DIR,
    createHash("sha256").update(shop).digest("hex").slice(0, 24),
  );
}

function assertKey(key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid cache key");
}

const EXT_TO_TYPE: Record<string, string> = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
};
const TYPE_TO_EXT = Object.fromEntries(
  Object.entries(EXT_TO_TYPE).map(([ext, type]) => [type, ext]),
);

class FileSystemImageCache implements ImageCacheStore {
  async get(shop: string, key: string): Promise<CachedImage | null> {
    assertKey(key);
    const dir = shopDir(shop);
    for (const [ext, contentType] of Object.entries(EXT_TO_TYPE)) {
      try {
        const body = await fs.readFile(path.join(dir, `${key}.${ext}`));
        return { body, contentType };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return null;
  }

  async set(shop: string, key: string, image: CachedImage): Promise<void> {
    assertKey(key);
    const ext = TYPE_TO_EXT[image.contentType];
    if (!ext) return;
    const dir = shopDir(shop);
    await fs.mkdir(dir, { recursive: true });
    // Write to a temp file then rename, so readers never see a partial file.
    const tmp = path.join(dir, `.${key}.${randomUUID()}.tmp`);
    await fs.writeFile(tmp, image.body);
    await fs.rename(tmp, path.join(dir, `${key}.${ext}`));
  }

  async clearShop(shop: string): Promise<void> {
    await fs.rm(shopDir(shop), { recursive: true, force: true });
  }
}

let store: ImageCacheStore | undefined;

export function getImageCache(): ImageCacheStore {
  store ??= new FileSystemImageCache();
  return store;
}

export function buildCacheKey(parts: Record<string, string | number>): string {
  const canonical = Object.keys(parts)
    .sort()
    .map((k) => `${k}=${parts[k]}`)
    .join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Ensures only one render runs per cache key at a time inside this process.
 * Concurrent requests for the same image share the same promise.
 */
const inFlight = new Map<string, Promise<CachedImage>>();

export function dedupe(
  key: string,
  work: () => Promise<CachedImage>,
): Promise<CachedImage> {
  const existing = inFlight.get(key);
  if (existing) return existing;
  const promise = work().finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

/** Limits how many Sharp renders run at once (CPU/memory protection). */
const MAX_CONCURRENT_RENDERS = Number(process.env.WATERMARK_MAX_RENDERS ?? 2);
let activeRenders = 0;
const waiting: (() => void)[] = [];

export async function withRenderSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeRenders >= MAX_CONCURRENT_RENDERS) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  activeRenders++;
  try {
    return await work();
  } finally {
    activeRenders--;
    waiting.shift()?.();
  }
}

/** Simple fixed-window limit on cache-miss renders per shop. */
const RENDERS_PER_MINUTE = Number(process.env.WATERMARK_RENDERS_PER_MINUTE ?? 120);
const renderWindows = new Map<string, { start: number; count: number }>();

export function allowRender(shop: string): boolean {
  const now = Date.now();
  const window = renderWindows.get(shop);
  if (!window || now - window.start > 60_000) {
    renderWindows.set(shop, { start: now, count: 1 });
    return true;
  }
  window.count++;
  return window.count <= RENDERS_PER_MINUTE;
}
