import sharp from "sharp";
import {
  computeWatermarkLayout,
  isWatermarkPosition,
  normalizeColor,
  WATERMARK_FONT_FAMILY,
  WATERMARK_POSITIONS,
  type WatermarkPosition,
  type WatermarkStyle,
} from "./watermark.constants";

export {
  isWatermarkPosition,
  normalizeColor,
  WATERMARK_POSITIONS,
  type WatermarkPosition,
};

export type WatermarkOptions = WatermarkStyle;

/** Bump when rendering output changes, so old cached images are not reused. */
export const RENDERER_VERSION = "3";

function escapeXml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Renders the watermark text into the image pixels and returns a new image
 * buffer in the same format as the input. The input buffer is never modified.
 */
export async function addWatermark(
  imageBuffer: Buffer,
  options: WatermarkOptions,
): Promise<Buffer> {
  if (!options.text.trim()) return imageBuffer;

  const meta = await sharp(imageBuffer).metadata();
  if (!meta.width || !meta.height) {
    throw new Error("Unsupported image: missing dimensions");
  }

  // EXIF orientation 5-8 means the visible image is rotated 90°.
  const swap = (meta.orientation ?? 1) >= 5;
  const width = swap ? meta.height : meta.width;
  const height = swap ? meta.width : meta.height;

  const l = computeWatermarkLayout(width, height, options);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <text x="${l.x}" y="${l.y}" text-anchor="${l.anchor}"${
    l.rotation ? ` transform="rotate(${l.rotation} ${l.cx} ${l.cy})"` : ""
  }
    font-family="${WATERMARK_FONT_FAMILY}"
    font-size="${l.fontSize}" font-weight="bold"
    fill="${l.fill}" fill-opacity="${l.fillOpacity}"
    stroke="${l.stroke}" stroke-opacity="${l.strokeOpacity}"
    stroke-width="${l.strokeWidth}" paint-order="stroke">${escapeXml(l.text)}</text>
</svg>`;

  // rotate() applies EXIF orientation before compositing (single encode).
  const pipeline = sharp(imageBuffer, { animated: false })
    .rotate()
    .composite([{ input: Buffer.from(svg), left: 0, top: 0 }]);

  switch (meta.format) {
    case "jpeg":
      return pipeline.jpeg({ quality: 88, mozjpeg: true }).toBuffer();
    case "webp":
      return pipeline.webp({ quality: 85 }).toBuffer();
    case "heif":
      return pipeline.avif({ quality: 60 }).toBuffer();
    case "png":
      return pipeline.png().toBuffer();
    default:
      // gif/tiff/etc: deliver as webp (single frame)
      return pipeline.webp({ quality: 85 }).toBuffer();
  }
}
