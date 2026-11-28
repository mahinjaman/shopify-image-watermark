// Shared watermark constants + layout math.
// Safe to import from both server and client (UI) code, so the admin live
// preview uses exactly the same geometry as the server-side Sharp renderer.

export const WATERMARK_POSITIONS = [
  "top-left",
  "top-right",
  "center",
  "bottom-left",
  "bottom-right",
] as const;

export type WatermarkPosition = (typeof WATERMARK_POSITIONS)[number];

export const GLOBAL_COLLECTION_ID = "all";

export const WATERMARK_FONT_FAMILY = "DejaVu Sans, Arial, Helvetica, sans-serif";

export const LIMITS = {
  textMax: 100,
  opacity: { min: 5, max: 100, default: 60 },
  fontSize: { min: 1, max: 20, default: 5 },
  priority: { min: -1000, max: 1000, default: 0 },
  rotation: { min: -90, max: 90, default: 0 },
} as const;

export const DEFAULT_COLOR = "#ffffff";

export function isWatermarkPosition(value: string): value is WatermarkPosition {
  return (WATERMARK_POSITIONS as readonly string[]).includes(value);
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function normalizeColor(value: string | null | undefined): string {
  const v = (value ?? "").trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  if (/^#[0-9a-f]{3}$/.test(v)) {
    return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  }
  const rgb = v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (rgb) {
    return `#${rgb
      .slice(1, 4)
      .map((n) => clamp(Number(n), 0, 255).toString(16).padStart(2, "0"))
      .join("")}`;
  }
  return DEFAULT_COLOR;
}

/** Black outline for light text, white outline for dark text. */
export function outlineFor(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.5 ? "#000000" : "#ffffff";
}

export type WatermarkStyle = {
  text: string;
  position: WatermarkPosition;
  opacity?: number;
  fontSize?: number;
  color?: string;
  /** Degrees, -90..90. Negative = counter-clockwise (e.g. -45 = diagonal up). */
  rotation?: number;
};

export type WatermarkLayout = {
  text: string;
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
  fontSize: number;
  strokeWidth: number;
  fill: string;
  fillOpacity: number;
  stroke: string;
  strokeOpacity: number;
  /** Rotation in degrees around (cx, cy); 0 = none. */
  rotation: number;
  cx: number;
  cy: number;
};

/** Computes where/how the text is drawn on an image of the given size. */
export function computeWatermarkLayout(
  width: number,
  height: number,
  style: WatermarkStyle,
): WatermarkLayout {
  const text = style.text.trim();
  const opacity =
    clamp(style.opacity ?? LIMITS.opacity.default, LIMITS.opacity.min, LIMITS.opacity.max) / 100;
  const sizePercent = clamp(
    style.fontSize ?? LIMITS.fontSize.default,
    LIMITS.fontSize.min,
    LIMITS.fontSize.max,
  );
  const fill = normalizeColor(style.color);

  const rotation = Math.round(
    clamp(style.rotation ?? 0, LIMITS.rotation.min, LIMITS.rotation.max),
  );
  const rad = (Math.abs(rotation) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Estimated text box per 1px of font size (~0.62em glyph width, bold sans).
  const widthPerPx = Math.max(1, text.length) * 0.62;
  // Size of the (rotated) text bounding box per 1px of font size.
  const boxWPerPx = widthPerPx * cos + 1 * sin;
  const boxHPerPx = widthPerPx * sin + 1 * cos;

  // Keep the (rotated) text inside the image.
  const maxByWidth = (width * 0.9) / boxWPerPx;
  const maxByHeight = (height * 0.9) / boxHPerPx;
  const fontSize = Math.max(
    10,
    Math.round(
      Math.min(
        (width * sizePercent) / 100,
        maxByWidth,
        rotation === 0 ? Infinity : maxByHeight,
      ),
    ),
  );
  const padding = Math.round(Math.min(width, height) * 0.04);

  const isRight = style.position.endsWith("right");
  const isLeft = style.position.endsWith("left");
  const isTop = style.position.startsWith("top");
  const isBottom = style.position.startsWith("bottom");

  const common = {
    text,
    fontSize,
    strokeWidth: Math.max(1, Math.round(fontSize / 18)),
    fill,
    fillOpacity: opacity,
    stroke: outlineFor(fill),
    strokeOpacity: opacity * 0.5,
    rotation,
  };

  if (rotation === 0) {
    // Exact edge alignment using text-anchor (no width estimate needed).
    const x = isLeft ? padding : isRight ? width - padding : width / 2;
    // y is the text baseline.
    const y = isTop
      ? padding + fontSize * 0.8
      : isBottom
        ? height - padding - fontSize * 0.2
        : height / 2 + fontSize * 0.35;
    return {
      ...common,
      x,
      y,
      anchor: isLeft ? "start" : isRight ? "end" : "middle",
      cx: x,
      cy: y,
    };
  }

  // Rotated: place the centre of the rotated bounding box, rotate around it.
  const boxW = boxWPerPx * fontSize;
  const boxH = boxHPerPx * fontSize;
  const cx = isLeft ? padding + boxW / 2 : isRight ? width - padding - boxW / 2 : width / 2;
  const cy = isTop ? padding + boxH / 2 : isBottom ? height - padding - boxH / 2 : height / 2;

  return {
    ...common,
    x: cx,
    y: cy + fontSize * 0.35, // baseline so the glyphs are vertically centred
    anchor: "middle",
    cx,
    cy,
  };
}
