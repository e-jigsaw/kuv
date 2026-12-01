ALTER TABLE "apikey" DROP CONSTRAINT "apikey_key_unique";--> statement-breakpoint
UPDATE "apikey" SET "key_hash" = encode(sha256(convert_to("key", 'UTF8')), 'hex'), "key_prefix" = left("key", 6) WHERE ("key_hash" IS NULL OR "key_prefix" IS NULL) AND "key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "apikey" ALTER COLUMN "key_hash" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "apikey" ALTER COLUMN "key_prefix" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "apikey" DROP COLUMN "key";