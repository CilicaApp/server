ALTER TABLE "device" ADD COLUMN "removed_by" uuid;--> statement-breakpoint
ALTER TABLE "device" ADD COLUMN "removed_at_ms" bigint;--> statement-breakpoint
ALTER TABLE "device" ADD COLUMN "removal_signature" "bytea";