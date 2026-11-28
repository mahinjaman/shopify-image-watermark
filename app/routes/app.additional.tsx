import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useNavigate } from "react-router";
import { SaveBar, useAppBridge } from "@shopify/app-bridge-react";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { getImageCache } from "../utils/watermark-cache.server";
import { syncStorefrontConfig } from "../utils/watermark-settings.server";
import {
  buildWatermarkSvg,
  clamp,
  DEFAULT_COLOR,
  DESIGN_INFO,
  GLOBAL_COLLECTION_ID,
  isWatermarkDesign,
  isWatermarkPosition,
  LIMITS,
  normalizeColor,
  WATERMARK_DESIGNS,
  type WatermarkDesign,
  type WatermarkPosition,
} from "../utils/watermark.constants";

/* ────────────────────────────── Server ────────────────────────────── */

const COLLECTIONS_QUERY = `#graphql
  query WatermarkCollections {
    collections(first: 250, sortKey: TITLE) {
      nodes { id title productsCount { count } }
    }
  }
`;

const SAMPLE_FIELDS = `nodes { id title featuredMedia { preview { image { url width height } } } }`;

const SAMPLES_FROM_COLLECTION = `#graphql
  query WatermarkSamplesCollection($id: ID!) {
    collection(id: $id) { products(first: 8) { ${SAMPLE_FIELDS} } }
  }
`;

const SAMPLES_FROM_SHOP = `#graphql
  query WatermarkSamplesShop {
    products(first: 8, sortKey: UPDATED_AT, reverse: true) { ${SAMPLE_FIELDS} }
  }
`;

type SampleNode = {
  id: string;
  title: string;
  featuredMedia?: {
    preview?: { image?: { url: string; width?: number | null; height?: number | null } | null } | null;
  } | null;
};

type FormValues = {
  enabled: boolean;
  design: WatermarkDesign;
  text: string;
  position: WatermarkPosition;
  color: string;
  opacity: number;
  fontSize: number;
  rotation: number;
  priority: number;
};

const DEFAULT_VALUES: FormValues = {
  enabled: true,
  design: "classic",
  text: "",
  position: "bottom-right",
  color: DEFAULT_COLOR,
  opacity: LIMITS.opacity.default,
  fontSize: LIMITS.fontSize.default,
  rotation: LIMITS.rotation.default,
  priority: LIMITS.priority.default,
};

function toInt(value: unknown, min: number, max: number, fallback: number) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
}

export async function loader({ request }: LoaderFunctionArgs) {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;

  const collectionsRes = await admin.graphql(COLLECTIONS_QUERY);
  const collectionsJson = (await collectionsRes.json()) as {
    data?: {
      collections?: {
        nodes: { id: string; title: string; productsCount?: { count: number } | null }[];
      };
    };
  };
  const collections = (collectionsJson.data?.collections?.nodes ?? []).map((c) => ({
    id: c.id,
    title: c.title,
    productsCount: c.productsCount?.count ?? null,
  }));

  const requested = new URL(request.url).searchParams.get("collectionId");
  const collectionId =
    requested && collections.some((c) => c.id === requested)
      ? requested
      : GLOBAL_COLLECTION_ID;

  const settings = await prisma.watermarkSetting.findMany({ where: { shop } });
  const own = settings.find((s) => s.collectionId === collectionId) ?? null;
  const global = settings.find((s) => s.collectionId === GLOBAL_COLLECTION_ID) ?? null;

  // Sample product images for the live preview.
  let samples: { id: string; title: string; url: string; width: number; height: number }[] = [];
  try {
    const res =
      collectionId === GLOBAL_COLLECTION_ID
        ? await admin.graphql(SAMPLES_FROM_SHOP)
        : await admin.graphql(SAMPLES_FROM_COLLECTION, { variables: { id: collectionId } });
    const json = (await res.json()) as {
      data?: {
        products?: { nodes: SampleNode[] };
        collection?: { products: { nodes: SampleNode[] } } | null;
      };
    };
    const nodes = json.data?.products?.nodes ?? json.data?.collection?.products.nodes ?? [];
    samples = nodes.flatMap((n) => {
      const image = n.featuredMedia?.preview?.image;
      if (!image?.url) return [];
      const u = new URL(image.url);
      u.searchParams.set("width", "900");
      return [
        {
          id: n.id,
          title: n.title,
          url: u.toString(),
          // Original size from Shopify: only the aspect ratio matters for the
          // preview, and it doesn't depend on the <img> load event.
          width: image.width || 1000,
          height: image.height || 1000,
        },
      ];
    });
  } catch (error) {
    console.error("[watermark] sample images error:", error);
  }

  // Keep storefront config metafields in sync (idempotent).
  try {
    await syncStorefrontConfig(shop, admin.graphql);
  } catch (error) {
    console.error("[watermark] metafield sync failed:", error);
  }

  const titles = new Map(collections.map((c) => [c.id, c.title]));
  const rows = settings
    .map((s) => ({
      collectionId: s.collectionId,
      title:
        s.collectionId === GLOBAL_COLLECTION_ID
          ? "All products (global default)"
          : (titles.get(s.collectionId) ?? "Deleted collection"),
      text: s.text,
      position: s.position,
      color: normalizeColor(s.color),
      opacity: s.opacity,
      fontSize: s.fontSize,
      rotation: s.rotation,
      design: s.design,
      priority: s.priority,
      active: s.enabled && s.text.trim().length > 0,
      updatedAt: s.updatedAt.toISOString(),
    }))
    .sort((a, b) =>
      a.collectionId === GLOBAL_COLLECTION_ID
        ? -1
        : b.collectionId === GLOBAL_COLLECTION_ID
          ? 1
          : b.priority - a.priority || a.title.localeCompare(b.title),
    );

  return {
    collections,
    collectionId,
    hasOwnSetting: Boolean(own),
    values: own
      ? ({
          enabled: own.enabled,
          design: isWatermarkDesign(own.design) ? own.design : "classic",
          text: own.text,
          position: isWatermarkPosition(own.position) ? own.position : "bottom-right",
          color: normalizeColor(own.color),
          opacity: own.opacity,
          fontSize: own.fontSize,
          rotation: own.rotation,
          priority: own.priority,
        } satisfies FormValues)
      : DEFAULT_VALUES,
    version: own?.updatedAt.toISOString() ?? "new",
    globalActive: Boolean(global?.enabled && global.text.trim()),
    globalText: global?.text ?? "",
    samples,
    rows,
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  if (intent === "clearCache") {
    await getImageCache().clearShop(shop);
    return { ok: true, intent, message: "Image cache cleared" };
  }

  const collectionId = String(form.get("collectionId") ?? "");
  if (
    collectionId !== GLOBAL_COLLECTION_ID &&
    !/^gid:\/\/shopify\/Collection\/\d+$/.test(collectionId)
  ) {
    return { ok: false, intent, message: "Invalid collection" };
  }

  if (intent === "delete") {
    await prisma.watermarkSetting.deleteMany({ where: { shop, collectionId } });
  } else if (intent === "save") {
    const text = String(form.get("text") ?? "").trim();
    const position = String(form.get("position") ?? "");
    if (!isWatermarkPosition(position)) {
      return { ok: false, intent, message: "Invalid position" };
    }
    if (text.length > LIMITS.textMax) {
      return { ok: false, intent, message: `Text must be ${LIMITS.textMax} characters or less` };
    }
    const design = String(form.get("design") ?? "classic");
    const data = {
      text,
      position,
      design: isWatermarkDesign(design) ? design : "classic",
      enabled: String(form.get("enabled")) === "true",
      color: normalizeColor(String(form.get("color") ?? "")),
      opacity: toInt(form.get("opacity"), LIMITS.opacity.min, LIMITS.opacity.max, LIMITS.opacity.default),
      fontSize: toInt(form.get("fontSize"), LIMITS.fontSize.min, LIMITS.fontSize.max, LIMITS.fontSize.default),
      rotation: toInt(form.get("rotation"), LIMITS.rotation.min, LIMITS.rotation.max, 0),
      priority: toInt(form.get("priority"), LIMITS.priority.min, LIMITS.priority.max, 0),
    };
    await prisma.watermarkSetting.upsert({
      where: { shop_collectionId: { shop, collectionId } },
      update: data,
      create: { shop, collectionId, ...data },
    });
  } else {
    return { ok: false, intent, message: "Unknown action" };
  }

  try {
    await syncStorefrontConfig(shop, admin.graphql);
  } catch (error) {
    console.error("[watermark] metafield sync failed:", error);
    return { ok: false, intent, message: "Saved, but storefront sync failed" };
  }

  return {
    ok: true,
    intent,
    message: intent === "delete" ? "Collection setting removed" : "Watermark saved",
  };
}

/* ────────────────────────────── Client ────────────────────────────── */

const POSITION_LABELS: Record<WatermarkPosition, string> = {
  "top-left": "Top left",
  "top-right": "Top right",
  center: "Center",
  "bottom-left": "Bottom left",
  "bottom-right": "Bottom right",
};

// 3×3 picker grid; null cells are not selectable.
const POSITION_GRID: (WatermarkPosition | null)[] = [
  "top-left", null, "top-right",
  null, "center", null,
  "bottom-left", null, "bottom-right",
];

const ROTATION_PRESETS = [
  { label: "0°", value: 0 },
  { label: "↗ −45°", value: -45 },
  { label: "↘ 45°", value: 45 },
  { label: "↑ −90°", value: -90 },
  { label: "↓ 90°", value: 90 },
];

const COLOR_PRESETS = ["#ffffff", "#000000", "#d4af37", "#e11d48", "#2563eb", "#16a34a"];

/** Spread helper: Polaris web components treat any present boolean attribute as true. */
const flag = (name: string, on: boolean) => (on ? { [name]: true } : {});

/**
 * Subscribes to `input`/`change` events of a Polaris web component.
 * (React 18 doesn't reliably forward events from custom elements.)
 */
function useFieldEvents<T extends HTMLElement>(onValue: (el: T) => void) {
  const handlerRef = useRef(onValue);
  useEffect(() => {
    handlerRef.current = onValue;
  });
  const cleanupRef = useRef<() => void>();

  return useCallback((el: T | null) => {
    cleanupRef.current?.();
    cleanupRef.current = undefined;
    if (!el) return;
    const listener = () => handlerRef.current(el);
    el.addEventListener("input", listener);
    el.addEventListener("change", listener);
    cleanupRef.current = () => {
      el.removeEventListener("input", listener);
      el.removeEventListener("change", listener);
    };
  }, []);
}

type ValueElement = HTMLElement & { value: string };
type CheckElement = HTMLElement & { checked: boolean };

export default function WatermarkManagerPage() {
  const data = useLoaderData<typeof loader>();
  // Remount the editor whenever the collection or saved data changes,
  // so form state always starts from what's in the database.
  return <Editor key={`${data.collectionId}:${data.version}`} data={data} />;
}

function Editor({ data }: { data: ReturnType<typeof useLoaderData<typeof loader>> }) {
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const saveFetcher = useFetcher<typeof action>();
  const cacheFetcher = useFetcher<typeof action>();

  const [values, setValues] = useState<FormValues>(data.values);
  const [sampleIndex, setSampleIndex] = useState(0);
  const [colorFieldKey, setColorFieldKey] = useState(0);
  const [resetKey, setResetKey] = useState(0);

  const isGlobal = data.collectionId === GLOBAL_COLLECTION_ID;
  const dirty = JSON.stringify(values) !== JSON.stringify(data.values);
  const saving = saveFetcher.state !== "idle";
  const textTooLong = values.text.length > LIMITS.textMax;

  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) =>
    setValues((v) => ({ ...v, [key]: value }));

  // Toasts for action results.
  useEffect(() => {
    if (saveFetcher.state === "idle" && saveFetcher.data) {
      shopify.toast.show(saveFetcher.data.message, { isError: !saveFetcher.data.ok });
    }
  }, [saveFetcher.state, saveFetcher.data, shopify]);

  useEffect(() => {
    if (cacheFetcher.state === "idle" && cacheFetcher.data) {
      shopify.toast.show(cacheFetcher.data.message, { isError: !cacheFetcher.data.ok });
    }
  }, [cacheFetcher.state, cacheFetcher.data, shopify]);

  const save = () => {
    if (textTooLong) return;
    saveFetcher.submit(
      {
        intent: "save",
        collectionId: data.collectionId,
        ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])),
      },
      { method: "post" },
    );
  };

  const discard = () => {
    setValues(data.values);
    setColorFieldKey((k) => k + 1);
    setResetKey((k) => k + 1);
  };

  const removeOverride = () => {
    if (!window.confirm("Remove this collection's watermark setting? Products will fall back to other collections or the global watermark.")) return;
    saveFetcher.submit({ intent: "delete", collectionId: data.collectionId }, { method: "post" });
  };

  const goToCollection = (id: string) => {
    if (id === data.collectionId) return;
    if (dirty && !window.confirm("You have unsaved changes. Discard them?")) return;
    navigate(`?collectionId=${encodeURIComponent(id)}`);
  };

  // Polaris field event bindings
  const collectionRef = useFieldEvents<ValueElement>((el) => goToCollection(el.value));
  const enabledRef = useFieldEvents<CheckElement>((el) => set("enabled", el.checked));
  const textRef = useFieldEvents<ValueElement>((el) => set("text", el.value));
  const colorRef = useFieldEvents<ValueElement>((el) => set("color", normalizeColor(el.value)));
  const priorityRef = useFieldEvents<ValueElement>((el) =>
    set("priority", toInt(el.value, LIMITS.priority.min, LIMITS.priority.max, 0)),
  );

  const selectedCollection = data.collections.find((c) => c.id === data.collectionId);
  const sample = data.samples[sampleIndex] ?? null;

  return (
    <s-page heading="Watermark Manager">
      <SaveBar id="watermark-save-bar" open={dirty}>
        <button variant="primary" onClick={save} disabled={saving || textTooLong}>
          Save
        </button>
        <button onClick={discard}>Discard</button>
      </SaveBar>

      <s-button slot="primary-action" variant="primary" onClick={save} {...flag("loading", saving)} {...flag("disabled", !dirty || textTooLong)}>
        Save
      </s-button>

      {/* ── Scope ── */}
      <s-section>
        <s-stack direction="inline" gap="base" alignItems="end" justifyContent="space-between">
          <s-box minInlineSize="260px" inlineSize="420px">
            <s-select ref={collectionRef} label="Apply watermark to" value={data.collectionId}>
              <s-option value={GLOBAL_COLLECTION_ID}>All products (global default)</s-option>
              <s-option-group label="Collections">
                {data.collections.map((c) => (
                  <s-option key={c.id} value={c.id}>
                    {c.title}
                    {c.productsCount !== null ? ` (${c.productsCount})` : ""}
                  </s-option>
                ))}
              </s-option-group>
            </s-select>
          </s-box>
          <s-stack direction="inline" gap="small-200">
            {isGlobal ? <s-badge tone="info">Global default</s-badge> : <s-badge>Collection</s-badge>}
            {data.hasOwnSetting ? (
              values.enabled && values.text.trim() ? (
                <s-badge tone="success">Active</s-badge>
              ) : (
                <s-badge tone="warning">Inactive</s-badge>
              )
            ) : (
              <s-badge tone="neutral">Not configured</s-badge>
            )}
          </s-stack>
        </s-stack>

        {!isGlobal && !data.hasOwnSetting && (
          <s-box paddingBlockStart="base">
            <s-banner tone="info">
              {data.globalActive
                ? `“${selectedCollection?.title}” has no own watermark yet, so its products currently use the global watermark “${data.globalText}”.`
                : `“${selectedCollection?.title}” has no own watermark yet, and no global watermark is active — its products show no watermark.`}
            </s-banner>
          </s-box>
        )}
      </s-section>

      {/* ── Editor + preview ── */}
      <s-grid gridTemplateColumns="@container (inline-size > 760px) 1fr 1fr, 1fr" gap="base">
        <s-section heading="Settings">
          <s-stack direction="block" gap="base">
            <s-switch
              key={`enabled-${resetKey}`}
              ref={enabledRef}
              label="Show watermark on storefront"
              details={values.enabled ? "Enabled" : "Disabled — this setting is ignored"}
              {...flag("checked", values.enabled)}
            />

            <s-text-field
              key={`text-${resetKey}`}
              ref={textRef}
              label="Watermark text"
              value={values.text}
              placeholder="e.g. MY BRAND"
              details={`${values.text.length}/${LIMITS.textMax} characters`}
              {...(textTooLong ? { error: `Maximum ${LIMITS.textMax} characters` } : {})}
            />

            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Design</s-text>
              <div style={styles.designGrid} role="radiogroup" aria-label="Watermark design">
                {WATERMARK_DESIGNS.map((d) => (
                  <button
                    key={d}
                    type="button"
                    role="radio"
                    aria-checked={values.design === d}
                    title={DESIGN_INFO[d].description}
                    onClick={() => set("design", d)}
                    style={{
                      ...styles.designCard,
                      ...(values.design === d ? styles.designCardActive : {}),
                    }}
                  >
                    <DesignThumb design={d} values={values} />
                    <span style={styles.designLabel}>{DESIGN_INFO[d].label}</span>
                  </button>
                ))}
              </div>
              <s-text color="subdued">{DESIGN_INFO[values.design].description}</s-text>
            </s-stack>

            <s-stack direction="block" gap="small-200">
              <s-text type="strong">Position</s-text>
              {values.design === "tiled" && (
                <s-text color="subdued">Tiled design covers the whole image, so position is not used.</s-text>
              )}
              <div style={styles.positionGrid} role="radiogroup" aria-label="Watermark position">
                {POSITION_GRID.map((p, i) =>
                  p ? (
                    <button
                      key={p}
                      type="button"
                      role="radio"
                      aria-checked={values.position === p}
                      title={POSITION_LABELS[p]}
                      onClick={() => set("position", p)}
                      style={{
                        ...styles.positionCell,
                        ...(values.position === p ? styles.positionCellActive : {}),
                      }}
                    >
                      <span style={{ ...styles.positionDot, ...(values.position === p ? styles.positionDotActive : {}) }} />
                    </button>
                  ) : (
                    <span key={`empty-${i}`} style={styles.positionEmpty} />
                  ),
                )}
              </div>
              <s-text color="subdued">{POSITION_LABELS[values.position]}</s-text>
            </s-stack>

            <s-stack direction="block" gap="small-200">
              <s-color-field
                key={`color-${colorFieldKey}-${resetKey}`}
                ref={colorRef}
                label="Text color"
                value={values.color}
              />
              <s-stack direction="inline" gap="small-200">
                {COLOR_PRESETS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    title={c}
                    aria-label={`Use color ${c}`}
                    onClick={() => {
                      set("color", c);
                      setColorFieldKey((k) => k + 1);
                    }}
                    style={{
                      ...styles.swatch,
                      background: c,
                      outline: values.color === c ? "2px solid #005bd3" : "none",
                    }}
                  />
                ))}
              </s-stack>
            </s-stack>

            <Slider
              label="Opacity"
              suffix="%"
              value={values.opacity}
              min={LIMITS.opacity.min}
              max={LIMITS.opacity.max}
              onChange={(v) => set("opacity", v)}
            />

            <Slider
              label="Text size"
              suffix="% of image width"
              value={values.fontSize}
              min={LIMITS.fontSize.min}
              max={LIMITS.fontSize.max}
              onChange={(v) => set("fontSize", v)}
            />

            <s-stack direction="block" gap="small-200">
              <Slider
                label="Rotation"
                suffix="°"
                value={values.rotation}
                min={LIMITS.rotation.min}
                max={LIMITS.rotation.max}
                onChange={(v) => set("rotation", v)}
              />
              <s-stack direction="inline" gap="small-200">
                {ROTATION_PRESETS.map((r) => (
                  <s-button
                    key={r.value}
                    variant={values.rotation === r.value ? "primary" : "secondary"}
                    onClick={() => set("rotation", r.value)}
                  >
                    {r.label}
                  </s-button>
                ))}
              </s-stack>
            </s-stack>

            {!isGlobal && (
              <s-number-field
                key={`priority-${resetKey}`}
                ref={priorityRef}
                label="Priority"
                value={String(values.priority)}
                min={LIMITS.priority.min}
                max={LIMITS.priority.max}
                details="If a product is in several collections, the highest priority wins."
              />
            )}

            <s-stack direction="inline" gap="small-200">
              <s-button variant="primary" onClick={save} {...flag("loading", saving)} {...flag("disabled", !dirty || textTooLong)}>
                Save
              </s-button>
              <s-button onClick={discard} {...flag("disabled", !dirty)}>
                Discard
              </s-button>
              {data.hasOwnSetting && (
                <s-button tone="critical" variant="tertiary" onClick={removeOverride}>
                  {isGlobal ? "Remove global watermark" : "Remove collection setting"}
                </s-button>
              )}
            </s-stack>
          </s-stack>
        </s-section>

        <s-section heading="Live preview">
          <s-stack direction="block" gap="base">
            <LivePreview
              key={sample?.url ?? "placeholder"}
              src={sample?.url ?? null}
              width={sample?.width ?? 1000}
              height={sample?.height ?? 1000}
              values={values}
            />
            {data.samples.length > 1 && (
              <s-stack direction="inline" gap="small-200">
                {data.samples.map((s, i) => (
                  <button
                    key={s.id}
                    type="button"
                    title={s.title}
                    aria-label={`Preview on ${s.title}`}
                    onClick={() => setSampleIndex(i)}
                    style={{
                      ...styles.thumb,
                      outline: i === sampleIndex ? "2px solid #005bd3" : "1px solid #e3e3e3",
                    }}
                  >
                    <img src={s.url.replace(/width=\d+/, "width=120")} alt="" style={styles.thumbImg} />
                  </button>
                ))}
              </s-stack>
            )}
            <s-text color="subdued">
              {sample
                ? `Preview on “${sample.title}”. Updates instantly as you edit — uses the same layout as the storefront image.`
                : "No product image found here — showing a sample background."}
            </s-text>
          </s-stack>
        </s-section>
      </s-grid>

      {/* ── Overview ── */}
      <s-section heading="All watermark settings">
        {data.rows.length === 0 ? (
          <s-paragraph>No watermark settings yet. Choose “All products” or a collection above to create one.</s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Applies to</s-table-header>
              <s-table-header>Text</s-table-header>
              <s-table-header>Style</s-table-header>
              <s-table-header>Priority</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header></s-table-header>
            </s-table-header-row>
            <s-table-body>
              {data.rows.map((r) => (
                <s-table-row key={r.collectionId}>
                  <s-table-cell>{r.title}</s-table-cell>
                  <s-table-cell>{r.text || "—"}</s-table-cell>
                  <s-table-cell>
                    <span style={styles.inlineRow}>
                      <span style={{ ...styles.miniSwatch, background: r.color }} />
                      {POSITION_LABELS[r.position as WatermarkPosition] ?? r.position} · {isWatermarkDesign(r.design) ? DESIGN_INFO[r.design].label : "Classic"} · {r.opacity}% · {r.fontSize}%{r.rotation ? ` · ${r.rotation}°` : ""}
                    </span>
                  </s-table-cell>
                  <s-table-cell>{r.collectionId === GLOBAL_COLLECTION_ID ? "Fallback" : r.priority}</s-table-cell>
                  <s-table-cell>
                    {r.active ? <s-badge tone="success">Active</s-badge> : <s-badge tone="warning">Inactive</s-badge>}
                  </s-table-cell>
                  <s-table-cell>
                    <s-button variant="tertiary" onClick={() => goToCollection(r.collectionId)}>
                      Edit
                    </s-button>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      {/* ── Aside ── */}
      <s-section slot="aside" heading="How it works">
        <s-stack direction="block" gap="small-200">
          <s-paragraph>For each product, the watermark is chosen in this order:</s-paragraph>
          <s-ordered-list>
            <s-list-item>An active setting of one of the product&apos;s collections (highest priority wins)</s-list-item>
            <s-list-item>The active global default</s-list-item>
            <s-list-item>No watermark</s-list-item>
          </s-ordered-list>
          <s-paragraph>
            Watermarks are drawn into the image pixels. Your original Shopify images are never changed.
          </s-paragraph>
          <s-paragraph>
            The theme app embed <s-text type="strong">Product Watermark</s-text> must be enabled in
            Online Store → Themes → Customize → App embeds.
          </s-paragraph>
        </s-stack>
      </s-section>

      <s-section slot="aside" heading="Image cache">
        <s-stack direction="block" gap="small-200">
          <s-paragraph>
            Watermarked images are generated once and cached. Changing a setting automatically creates new images — clearing is only needed to free disk space.
          </s-paragraph>
          <s-button
            tone="critical"
            onClick={() => {
              if (window.confirm("Clear all cached watermark images? They will be regenerated on demand.")) {
                cacheFetcher.submit({ intent: "clearCache" }, { method: "post" });
              }
            }}
            {...flag("loading", cacheFetcher.state !== "idle")}
          >
            Clear cache
          </s-button>
        </s-stack>
      </s-section>
    </s-page>
  );
}

function Slider(props: {
  label: string;
  suffix: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <s-stack direction="block" gap="small-200">
      <s-stack direction="inline" justifyContent="space-between">
        <s-text type="strong">{props.label}</s-text>
        <s-text color="subdued">
          {props.value}
          {props.suffix}
        </s-text>
      </s-stack>
      <input
        type="range"
        min={props.min}
        max={props.max}
        value={props.value}
        aria-label={props.label}
        onChange={(e) => props.onChange(Number(e.currentTarget.value))}
        style={styles.range}
      />
    </s-stack>
  );
}

function LivePreview({
  src,
  width,
  height,
  values,
}: {
  src: string | null;
  width: number;
  height: number;
  values: FormValues;
}) {
  // Size known up front (from the Admin API); refined from the real image if it differs.
  const [dims, setDims] = useState({ w: width, h: height });

  const measure = (img: HTMLImageElement | null) => {
    if (!img || !img.complete || !img.naturalWidth) return;
    const ratio = img.naturalWidth / img.naturalHeight;
    if (Math.abs(ratio - dims.w / dims.h) > 0.01) {
      setDims({ w: img.naturalWidth, h: img.naturalHeight });
    }
  };

  const overlay = useMemo(() => svgDataUri(buildWatermarkSvg(dims.w, dims.h, values)), [dims, values]);

  return (
    <div style={styles.previewFrame}>
      {src ? (
        <img
          key={src}
          src={src}
          alt="Product preview"
          style={styles.previewImg}
          onLoad={(e) => measure(e.currentTarget)}
        />
      ) : (
        <div style={styles.previewPlaceholder} />
      )}

      {overlay && (
        <img
          src={overlay}
          alt=""
          aria-hidden="true"
          style={{ ...styles.previewOverlay, opacity: values.enabled ? 1 : 0.35 }}
        />
      )}

      {!values.enabled && <span style={styles.previewBadge}>Disabled — not shown on storefront</span>}
      {!values.text.trim() && <span style={styles.previewBadge}>Enter watermark text to preview</span>}
    </div>
  );
}

function svgDataUri(svg: string | null) {
  return svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : null;
}

/** Small sample tile showing what a design looks like with the current text/color. */
function DesignThumb({ design, values }: { design: WatermarkDesign; values: FormValues }) {
  const src = useMemo(
    () =>
      svgDataUri(
        buildWatermarkSvg(160, 100, {
          text: values.text.trim() || "Brand",
          position: "center",
          design,
          color: values.color,
          opacity: Math.max(70, values.opacity),
          fontSize: design === "tiled" ? 9 : 14,
          rotation: design === "tiled" ? -30 : 0,
        }),
      ),
    [design, values.text, values.color, values.opacity],
  );
  return (
    <span style={styles.designThumb}>
      {src && <img src={src} alt="" style={styles.designThumbImg} />}
    </span>
  );
}

const styles: Record<string, React.CSSProperties> = {
  designGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))",
    gap: 8,
  },
  designCard: {
    display: "flex",
    flexDirection: "column",
    gap: 6,
    padding: 6,
    border: "1px solid #d4d4d4",
    borderRadius: 10,
    background: "#fff",
    cursor: "pointer",
    textAlign: "center",
  },
  designCardActive: { borderColor: "#005bd3", boxShadow: "0 0 0 1px #005bd3", background: "#f2f8ff" },
  designThumb: {
    display: "block",
    width: "100%",
    aspectRatio: "16 / 10",
    borderRadius: 6,
    overflow: "hidden",
    background: "linear-gradient(135deg, #e9e4da 0%, #8aa1b8 55%, #3b4b5c 100%)",
  },
  designThumbImg: { width: "100%", height: "100%", display: "block" },
  designLabel: { fontSize: 12, fontWeight: 600, color: "#303030" },
  positionGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(3, 1fr)",
    gap: 6,
    width: 168,
    aspectRatio: "4 / 3",
    padding: 8,
    borderRadius: 10,
    border: "1px solid #e3e3e3",
    background: "linear-gradient(135deg, #f7f7f7, #ececec)",
  },
  positionCell: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    border: "1px solid #d4d4d4",
    borderRadius: 6,
    background: "#fff",
    cursor: "pointer",
    padding: 0,
  },
  positionCellActive: { borderColor: "#005bd3", background: "#eaf4ff" },
  positionDot: { width: 10, height: 10, borderRadius: "50%", background: "#c9c9c9" },
  positionDotActive: { background: "#005bd3" },
  positionEmpty: { borderRadius: 6 },
  swatch: {
    width: 28,
    height: 28,
    borderRadius: "50%",
    border: "1px solid #c9c9c9",
    cursor: "pointer",
    outlineOffset: 2,
    padding: 0,
  },
  range: { width: "100%", accentColor: "#303030" },
  previewFrame: {
    position: "relative",
    width: "100%",
    borderRadius: 12,
    overflow: "hidden",
    border: "1px solid #e3e3e3",
    background: "#f6f6f7",
  },
  previewImg: { display: "block", width: "100%", height: "auto" },
  previewPlaceholder: {
    width: "100%",
    aspectRatio: "1 / 1",
    background: "linear-gradient(135deg, #8aa1b8 0%, #c3cfda 50%, #7d8fa3 100%)",
  },
  previewOverlay: { position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" },
  previewBadge: {
    position: "absolute",
    left: 12,
    top: 12,
    padding: "4px 10px",
    borderRadius: 999,
    background: "rgba(0,0,0,0.7)",
    color: "#fff",
    fontSize: 12,
  },
  thumb: {
    width: 56,
    height: 56,
    padding: 0,
    borderRadius: 8,
    overflow: "hidden",
    border: "none",
    cursor: "pointer",
    outlineOffset: 1,
    background: "#fff",
  },
  thumbImg: { width: "100%", height: "100%", objectFit: "cover", display: "block" },
  inlineRow: { display: "inline-flex", alignItems: "center", gap: 6 },
  miniSwatch: { width: 12, height: 12, borderRadius: "50%", border: "1px solid #c9c9c9", display: "inline-block" },
};
