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

export const WATERMARK_DESIGNS = ["classic", "shadow", "badge", "outline", "tiled"] as const;
export type WatermarkDesign = (typeof WATERMARK_DESIGNS)[number];

export const DESIGN_INFO: Record<WatermarkDesign, { label: string; description: string }> = {
  classic: { label: "Classic", description: "Solid text with a thin outline" },
  shadow: { label: "Shadow", description: "Soft drop shadow, no outline" },
  badge: { label: "Badge", description: "Text on a rounded label" },
  outline: { label: "Outline", description: "Hollow, outlined letters" },
  tiled: { label: "Tiled", description: "Repeated across the whole image" },
};

export function isWatermarkDesign(value: string): value is WatermarkDesign {
  return (WATERMARK_DESIGNS as readonly string[]).includes(value);
}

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
  /** Visual design, default "classic". */
  design?: string;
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

/**
 * Estimated width of `text` in em for a bold sans-serif font (DejaVu Sans Bold
 * on the server, Arial/Helvetica Bold in browsers). Per-character classes are
 * much closer than a single average, so labels and edge placement fit.
 */
export function estimateTextWidthEm(text: string): number {
  let w = 0;
  for (const ch of text) {
    if (ch === " ") w += 0.35;
    else if ("iIl.,:;'|!".includes(ch)) w += 0.36;
    else if ("fjrt()[]-".includes(ch)) w += 0.47;
    else if ("mwMW@".includes(ch)) w += 1.0;
    else if (/[A-Z]/.test(ch)) w += 0.77;
    else if (/[0-9]/.test(ch)) w += 0.7;
    else if (/[a-z]/.test(ch)) w += 0.66;
    else w += 0.9; // other scripts / symbols: be generous
  }
  return Math.max(0.5, w);
}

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

  // Estimated text box per 1px of font size (badge adds its label padding).
  const isBadge = style.design === "badge";
  const widthPerPx = estimateTextWidthEm(text) + (isBadge ? 1.1 : 0);
  const heightPerPx = isBadge ? 1.6 : 1;
  // Size of the (rotated) text bounding box per 1px of font size.
  const boxWPerPx = widthPerPx * cos + heightPerPx * sin;
  const boxHPerPx = widthPerPx * sin + heightPerPx * cos;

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

export function escapeXml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Builds the complete watermark overlay as an SVG document of the image size.
 * Used by BOTH the server (Sharp composite) and the admin live preview, so the
 * preview always matches what customers get. Returns null if there's no text.
 */
export function buildWatermarkSvg(
  width: number,
  height: number,
  style: WatermarkStyle,
): string | null {
  const design: WatermarkDesign =
    style.design && isWatermarkDesign(style.design) ? style.design : "classic";
  const l = computeWatermarkLayout(width, height, style);
  if (!l.text) return null;

  const t = escapeXml(l.text);
  const font = `font-family="${WATERMARK_FONT_FAMILY}" font-weight="bold" font-size="${l.fontSize}"`;
  const solid = `fill="${l.fill}" fill-opacity="${r2(l.fillOpacity)}"`;
  const outlined = `stroke="${l.stroke}" stroke-opacity="${r2(l.strokeOpacity)}" stroke-width="${l.strokeWidth}" paint-order="stroke"`;
  const rotate = l.rotation ? ` transform="rotate(${l.rotation} ${r2(l.cx)} ${r2(l.cy)})"` : "";
  const textAt = (x: number, y: number, attrs: string, anchor: string = l.anchor) =>
    `<text x="${r2(x)}" y="${r2(y)}" text-anchor="${anchor}" ${font} ${attrs}>${t}</text>`;

  let defs = "";
  let body = "";

  switch (design) {
    case "shadow": {
      const blur = r2(Math.max(1, l.fontSize * 0.06));
      const offset = r2(Math.max(1, l.fontSize * 0.05));
      defs = `<filter id="wm-shadow" x="-20%" y="-50%" width="140%" height="200%">
  <feGaussianBlur in="SourceAlpha" stdDeviation="${blur}"/>
  <feOffset dx="${offset}" dy="${offset}" result="o"/>
  <feFlood flood-color="#000000" flood-opacity="${r2(Math.min(0.85, l.fillOpacity + 0.15))}"/>
  <feComposite in2="o" operator="in"/>
  <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
</filter>`;
      body = `<g${rotate}>${textAt(l.x, l.y, `${solid} filter="url(#wm-shadow)"`)}</g>`;
      break;
    }

    case "outline": {
      const sw = r2(Math.max(1.5, l.fontSize / 14));
      body = `<g${rotate}>${textAt(l.x, l.y, `fill="none" stroke="${l.fill}" stroke-opacity="${r2(l.fillOpacity)}" stroke-width="${sw}"`)}</g>`;
      break;
    }

    case "badge": {
      const textW = estimateTextWidthEm(l.text) * l.fontSize;
      const padX = l.fontSize * 0.55;
      const padY = l.fontSize * 0.3;
      const pos = style.position;
      // Move inward so the label (not just the text) stays inside the image.
      const dx = l.rotation ? 0 : pos.endsWith("left") ? padX : pos.endsWith("right") ? -padX : 0;
      const dy = l.rotation ? 0 : pos.startsWith("top") ? padY : pos.startsWith("bottom") ? -padY : 0;
      const x = l.x + dx;
      const y = l.y + dy;
      const left = l.anchor === "start" ? x : l.anchor === "end" ? x - textW : x - textW / 2;
      const boxW = textW + padX * 2;
      const boxH = l.fontSize * 0.98 + padY * 2;
      const boxX = left - padX;
      const boxY = y - l.fontSize * 0.78 - padY;
      body = `<g${rotate}>
  <rect x="${r2(boxX)}" y="${r2(boxY)}" width="${r2(boxW)}" height="${r2(boxH)}" rx="${r2(boxH * 0.3)}" fill="${l.stroke}" fill-opacity="${r2(Math.min(0.8, l.fillOpacity * 0.75))}"/>
  ${textAt(x, y, solid)}
</g>`;
      break;
    }

    case "tiled": {
      const angle = l.rotation || -30;
      const textW = estimateTextWidthEm(l.text) * l.fontSize;
      let stepX = textW + l.fontSize * 3;
      let stepY = l.fontSize * 4;
      const diag = Math.sqrt(width * width + height * height);
      // Cap the number of repetitions for very small text.
      const maxItems = 1500;
      const estimate = (diag / stepX + 2) * (diag / stepY + 2);
      if (estimate > maxItems) {
        const k = Math.sqrt(estimate / maxItems);
        stepX *= k;
        stepY *= k;
      }
      const cx = width / 2;
      const cy = height / 2;
      const items: string[] = [];
      let row = 0;
      for (let y = cy - diag / 2; y <= cy + diag / 2 + stepY; y += stepY, row++) {
        const shift = row % 2 ? stepX / 2 : 0;
        for (let x = cx - diag / 2 - stepX + shift; x <= cx + diag / 2 + stepX; x += stepX) {
          items.push(textAt(x, y, `${solid} ${outlined}`, "middle"));
        }
      }
      body = `<g transform="rotate(${angle} ${r2(cx)} ${r2(cy)})">${items.join("")}</g>`;
      break;
    }

    default: {
      body = `<g${rotate}>${textAt(l.x, l.y, `${solid} ${outlined}`)}</g>`;
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${
    defs ? `<defs>${defs}</defs>` : ""
  }${body}</svg>`;
}
