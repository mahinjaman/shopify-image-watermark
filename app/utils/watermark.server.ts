import sharp from "sharp";
import {
  buildWatermarkSvg,
  isWatermarkDesign,
  isWatermarkPosition,
  normalizeColor,
  WATERMARK_POSITIONS,
  type WatermarkPosition,
  type WatermarkStyle,
} from "./watermark.constants";

export {
  isWatermarkDesign,
  isWatermarkPosition,
  normalizeColor,
  WATERMARK_POSITIONS,
  type WatermarkPosition,
};

export type WatermarkOptions = WatermarkStyle;

/** Bump when rendering output changes, so old cached images are not reused. */
export const RENDERER_VERSION = "4";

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

  const svg = buildWatermarkSvg(width, height, options);
  if (!svg) return imageBuffer;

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
