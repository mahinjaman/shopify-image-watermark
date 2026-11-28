-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_WatermarkSetting" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL DEFAULT 'all',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "text" TEXT NOT NULL DEFAULT '',
    "position" TEXT NOT NULL DEFAULT 'bottom-right',
    "color" TEXT NOT NULL DEFAULT '#ffffff',
    "opacity" INTEGER NOT NULL DEFAULT 60,
    "fontSize" INTEGER NOT NULL DEFAULT 5,
    "rotation" INTEGER NOT NULL DEFAULT 0,
    "design" TEXT NOT NULL DEFAULT 'classic',
    "priority" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL
);
INSERT INTO "new_WatermarkSetting" ("collectionId", "color", "enabled", "fontSize", "id", "opacity", "position", "priority", "rotation", "shop", "text", "updatedAt") SELECT "collectionId", "color", "enabled", "fontSize", "id", "opacity", "position", "priority", "rotation", "shop", "text", "updatedAt" FROM "WatermarkSetting";
DROP TABLE "WatermarkSetting";
ALTER TABLE "new_WatermarkSetting" RENAME TO "WatermarkSetting";
CREATE UNIQUE INDEX "WatermarkSetting_shop_collectionId_key" ON "WatermarkSetting"("shop", "collectionId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
