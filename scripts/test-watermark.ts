import fs from "node:fs";
import sharp from "sharp";
import { addWatermark } from "../app/utils/watermark.server";

async function main() {
  const original = await sharp({
    create: {
      width: 800,
      height: 500,
      channels: 3,
      background: "#8db9d8",
    },
  })
    .png()
    .toBuffer();

  const result = await addWatermark(original, {
    text: "MY WATERMARK",
    position: "center",
  });

  fs.writeFileSync(
    "public/test/watermark-result.png",
    result,
  );

  console.log("SUCCESS: Watermark image created!");
}

main().catch(console.error);