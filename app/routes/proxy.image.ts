import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  addWatermark,
  isWatermarkPosition,
  normalizeColor,
  RENDERER_VERSION,
} from "../utils/watermark.server";
import {
  allowRender,
  buildCacheKey,
  dedupe,
  getImageCache,
  withRenderSlot,
  type CachedImage,
} from "../utils/watermark-cache.server";
import { resolveWatermarkSetting } from "../utils/watermark-settings.server";

/**
 * Public storefront image endpoint, reached through the App Proxy:
 *   https://{shop}/apps/watermark/image?product_id=123&src=name.jpg&w=800
 *
 * Security model:
 * - Shopify signs every proxied request; authenticate.public.appProxy verifies it,
 *   so `shop` is trusted. Query params are client-controlled and validated here.
 * - `src` is only a file name. The real image URL always comes from the Admin API
 *   (product media), so arbitrary URLs are never fetched (no SSRF).
 * - Width is snapped to a fixed list, limiting how many variants can be generated.
 */

const ALLOWED_WIDTHS = [200, 300, 400, 500, 600, 800, 1000, 1200, 1500, 2000];
const DEFAULT_WIDTH = 1000;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const PRODUCT_TTL_MS = 60_000;

const PRODUCT_QUERY = `#graphql
  query WatermarkProduct($id: ID!) {
    product(id: $id) {
      collections(first: 250) { nodes { id } }
      media(first: 250) {
        nodes {
          ... on MediaImage { image { url } }
        }
      }
    }
  }
`;

type ProductInfo = { collectionIds: string[]; imageUrls: string[] };

const productCache = new Map<string, { expires: number; info: ProductInfo | null }>();

/** "/cdn/shop/files/Name_800x.jpg?v=1" or full URL -> "name.jpg" */
function normalizeFileName(value: string): string | null {
  try {
    const url = new URL(value, "https://placeholder.invalid");
    const last = url.pathname.split("/").pop() ?? "";
    if (!last || last.length > 300) return null;
    return decodeURIComponent(last)
      .toLowerCase()
      .replace(
        /_(?:\d+x\d*|\d*x\d+|pico|icon|thumb|small|compact|medium|large|grande|original|master)(?:_crop_[a-z]+)?(?:@\dx)?(?=\.[a-z0-9]+$)/,
        "",
      );
  } catch {
    return null;
  }
}

function pickWidth(raw: string | null): number {
  const requested = Number(raw ?? DEFAULT_WIDTH);
  if (!Number.isFinite(requested) || requested <= 0) return DEFAULT_WIDTH;
  return ALLOWED_WIDTHS.find((w) => w >= requested) ?? ALLOWED_WIDTHS.at(-1)!;
}

type Graphql = (
  query: string,
  options?: { variables?: Record<string, unknown> },
) => Promise<Response>;

async function getProductInfo(
  shop: string,
  productId: string,
  graphql: Graphql,
): Promise<ProductInfo | null> {
  const cacheKey = `${shop}:${productId}`;
  const cached = productCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.info;

  const response = await graphql(PRODUCT_QUERY, {
    variables: { id: `gid://shopify/Product/${productId}` },
  });
  const json = (await response.json()) as {
    data?: {
      product?: {
        collections: { nodes: { id: string }[] };
        media: { nodes: { image?: { url: string } | null }[] };
      } | null;
    };
  };

  const product = json.data?.product;
  const info = product
    ? {
        collectionIds: product.collections.nodes.map((c) => c.id),
        imageUrls: product.media.nodes
          .map((m) => m.image?.url)
          .filter((u): u is string => Boolean(u)),
      }
    : null;

  if (productCache.size > 5000) productCache.clear();
  productCache.set(cacheKey, { expires: Date.now() + PRODUCT_TTL_MS, info });
  return info;
}

function imageResponse(image: CachedImage, cacheStatus: string, versioned: boolean) {
  return new Response(new Uint8Array(image.body), {
    headers: {
      "Content-Type": image.contentType,
      // Versioned URLs (v=settings version) can be cached long by browsers.
      "Cache-Control": versioned
        ? "public, max-age=86400, stale-while-revalidate=604800"
        : "public, max-age=300",
      "X-Watermark-Cache": cacheStatus,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function originalRedirect(url: URL) {
  return new Response(null, {
    status: 302,
    headers: { Location: url.toString(), "Cache-Control": "public, max-age=300" },
  });
}

export async function loader({ request }: LoaderFunctionArgs) {
  try {
    const { session, admin } = await authenticate.public.appProxy(request);

    if (!session || !admin) {
      return new Response("App not installed for this shop", { status: 404 });
    }
    const shop = session.shop;

    const url = new URL(request.url);
    const productId = url.searchParams.get("product_id") ?? "";
    const wantedName = normalizeFileName(url.searchParams.get("src") ?? "");
    const width = pickWidth(url.searchParams.get("w"));
    const versioned = /^\d{1,20}$/.test(url.searchParams.get("v") ?? "");

    if (!/^\d{1,20}$/.test(productId)) {
      return new Response("Invalid product_id", { status: 400 });
    }
    if (!wantedName) {
      return new Response("Invalid src", { status: 400 });
    }

    const product = await getProductInfo(shop, productId, admin.graphql);
    if (!product) {
      return new Response("Product not found", { status: 404 });
    }

    const originalUrl = product.imageUrls.find(
      (u) => normalizeFileName(u) === wantedName,
    );
    if (!originalUrl) {
      return new Response("Image does not belong to this product", { status: 400 });
    }

    const sourceUrl = new URL(originalUrl);
    if (sourceUrl.protocol !== "https:" || sourceUrl.hostname !== "cdn.shopify.com") {
      return new Response("Untrusted image host", { status: 400 });
    }
    sourceUrl.searchParams.set("width", String(width));

    const setting = await resolveWatermarkSetting(shop, product.collectionIds);
    if (!setting) {
      return originalRedirect(sourceUrl);
    }

    const position = isWatermarkPosition(setting.position)
      ? setting.position
      : "bottom-right";

    // Original URL includes Shopify's ?v= so a replaced image gets a new key.
    const cacheKey = buildCacheKey({
      shop,
      image: originalUrl,
      width,
      text: setting.text,
      position,
      opacity: setting.opacity,
      fontSize: setting.fontSize,
      color: normalizeColor(setting.color),
      rotation: setting.rotation,
      design: setting.design,
      renderer: RENDERER_VERSION,
    });

    const cache = getImageCache();
    const hit = await cache.get(shop, cacheKey);
    if (hit) return imageResponse(hit, "HIT", versioned);

    if (!allowRender(shop)) {
      // Too many fresh renders: serve the original rather than overload.
      return originalRedirect(sourceUrl);
    }

    const image = await dedupe(cacheKey, async () => {
      const fetched = await fetch(sourceUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!fetched.ok) {
        throw new Error(`Original image fetch failed: ${fetched.status}`);
      }
      const declared = Number(fetched.headers.get("content-length") ?? 0);
      if (declared > MAX_IMAGE_BYTES) throw new Error("Image too large");

      const input = Buffer.from(await fetched.arrayBuffer());
      if (input.byteLength > MAX_IMAGE_BYTES) throw new Error("Image too large");

      const body = await withRenderSlot(() =>
        addWatermark(input, {
          text: setting.text,
          position,
          opacity: setting.opacity,
          fontSize: setting.fontSize,
          color: setting.color,
          rotation: setting.rotation,
          design: setting.design,
        }),
      );

      const contentType = detectContentType(body);
      const result = { body, contentType };
      await cache.set(shop, cacheKey, result);
      return result;
    });

    return imageResponse(image, "MISS", versioned);
  } catch (error) {
    if (error instanceof Response) throw error;
    console.error("[watermark] proxy image error:", error);
    return new Response("Watermark processing failed", { status: 500 });
  }
}

function detectContentType(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
  if (buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buf.subarray(4, 12).toString("ascii").startsWith("ftypavi")) return "image/avif";
  return "application/octet-stream";
}
