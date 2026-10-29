/*
  Warnings:

  - You are about to drop the column `durationUnit` on the `Indent` table. All the data in the column will be lost.
  - You are about to drop the column `durationValue` on the `Indent` table. All the data in the column will be lost.
  - You are about to drop the column `nature` on the `Indent` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "Indent" DROP COLUMN "durationUnit",
DROP COLUMN "durationValue",
DROP COLUMN "nature";

-- AlterTable
ALTER TABLE "IndentItem" ADD COLUMN     "description" TEXT,
ADD COLUMN     "partNumber" TEXT;
