ALTER TABLE "apikey" ALTER COLUMN "key" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "apikey" ADD COLUMN "key_hash" text;--> statement-breakpoint
ALTER TABLE "apikey" ADD COLUMN "key_prefix" text;--> statement-breakpoint
UPDATE "apikey" SET "key_hash" = encode(sha256(convert_to("key", 'UTF8')), 'hex'), "key_prefix" = left("key", 6);--> statement-breakpoint
ALTER TABLE "apikey" ADD CONSTRAINT "apikey_key_hash_unique" UNIQUE("key_hash");