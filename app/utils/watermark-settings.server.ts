import type { WatermarkSetting } from "@prisma/client";
import prisma from "../db.server";
import { GLOBAL_COLLECTION_ID } from "./watermark.constants";

export { GLOBAL_COLLECTION_ID };

/**
 * Priority rule (deterministic):
 * 1. Enabled collection settings (non-empty text) for collections the product is in.
 *    Highest `priority` wins; ties are broken by collectionId (ascending).
 * 2. Otherwise the enabled global ("all") setting.
 * 3. Otherwise no watermark.
 */
export async function resolveWatermarkSetting(
  shop: string,
  collectionIds: string[],
): Promise<WatermarkSetting | null> {
  const candidates = await prisma.watermarkSetting.findMany({
    where: {
      shop,
      enabled: true,
      text: { not: "" },
      collectionId: { in: [...collectionIds, GLOBAL_COLLECTION_ID] },
    },
  });

  const specific = candidates
    .filter((s) => s.collectionId !== GLOBAL_COLLECTION_ID)
    .sort(
      (a, b) =>
        b.priority - a.priority || a.collectionId.localeCompare(b.collectionId),
    )[0];

  return (
    specific ??
    candidates.find((s) => s.collectionId === GLOBAL_COLLECTION_ID) ??
    null
  );
}

type AdminGraphql = (
  query: string,
  options?: { variables?: Record<string, unknown> },
) => Promise<Response>;

/**
 * Publishes a small summary of the settings as app-data metafields on the
 * app installation, so the theme app embed (Liquid) knows:
 * - which collections are watermarked (to skip products that are not)
 * - a version string used for browser cache-busting when settings change
 */
export async function syncStorefrontConfig(
  shop: string,
  graphql: AdminGraphql,
): Promise<void> {
  const settings = await prisma.watermarkSetting.findMany({
    where: { shop, enabled: true, text: { not: "" } },
  });

  const allSettings = await prisma.watermarkSetting.findMany({
    where: { shop },
    select: { updatedAt: true },
  });
  const version = String(
    Math.max(0, ...allSettings.map((s) => s.updatedAt.getTime())),
  );

  const hasGlobal = settings.some((s) => s.collectionId === GLOBAL_COLLECTION_ID);
  // Store numeric ids wrapped in commas: ",123,456," -> Liquid `contains ",123,"`
  const numericIds = settings
    .filter((s) => s.collectionId !== GLOBAL_COLLECTION_ID)
    .map((s) => s.collectionId.split("/").pop())
    .filter(Boolean);
  const collections = `,${numericIds.join(",")},`;

  const idResponse = await graphql(`#graphql
    query WatermarkAppInstallation { currentAppInstallation { id } }
  `);
  const idJson = (await idResponse.json()) as {
    data?: { currentAppInstallation?: { id: string } };
  };
  const ownerId = idJson.data?.currentAppInstallation?.id;
  if (!ownerId) throw new Error("Could not read currentAppInstallation id");

  const metafields = [
    { key: "version", type: "single_line_text_field", value: version },
    { key: "global", type: "single_line_text_field", value: hasGlobal ? "1" : "0" },
    { key: "collections", type: "multi_line_text_field", value: collections },
  ].map((m) => ({ ...m, namespace: "watermark", ownerId }));

  const setResponse = await graphql(
    `#graphql
      mutation WatermarkSyncConfig($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors { field message }
        }
      }
    `,
    { variables: { metafields } },
  );
  const setJson = (await setResponse.json()) as {
    data?: { metafieldsSet?: { userErrors: { message: string }[] } };
  };
  const errors = setJson.data?.metafieldsSet?.userErrors ?? [];
  if (errors.length) {
    throw new Error(errors.map((e) => e.message).join("; "));
  }
}
