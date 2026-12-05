ALTER TABLE "space_invite" ADD COLUMN "added_device" uuid;--> statement-breakpoint
ALTER TABLE "space_invite" ADD COLUMN "added_at_ms" bigint;--> statement-breakpoint
ALTER TABLE "space_invite" ADD COLUMN "added_signature" "bytea";--> statement-breakpoint
ALTER TABLE "space_member" ADD COLUMN "added_device" uuid;--> statement-breakpoint
ALTER TABLE "space_member" ADD COLUMN "added_at_ms" bigint;--> statement-breakpoint
ALTER TABLE "space_member" ADD COLUMN "added_signature" "bytea";