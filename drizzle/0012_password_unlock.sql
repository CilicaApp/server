CREATE TABLE "password_ticket" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"sealed" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "password_unlock" (
	"user_id" text PRIMARY KEY NOT NULL,
	"public_key" "bytea" NOT NULL,
	"certificate" "bytea" NOT NULL,
	"wrap" "bytea" NOT NULL,
	"generation" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
DROP TABLE "device_approval" CASCADE;--> statement-breakpoint
ALTER TABLE "password_unlock" ADD CONSTRAINT "password_unlock_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "password_ticket_expires_at_index" ON "password_ticket" USING btree ("expires_at");--> statement-breakpoint
-- Device approval is gone: stop its clean-up schedule and drop any jobs it queued
DELETE FROM "schedule" WHERE "name" = 'housekeeping.approvals';--> statement-breakpoint
DELETE FROM "job" WHERE "queue" = 'housekeeping.approvals';
