-- CreateTable
CREATE TABLE "WatermarkSetting" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL DEFAULT 'all',
    "text" TEXT NOT NULL DEFAULT '',
    "position" TEXT NOT NULL DEFAULT 'bottom-right',
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "WatermarkSetting_shop_collectionId_key" ON "WatermarkSetting"("shop", "collectionId");
