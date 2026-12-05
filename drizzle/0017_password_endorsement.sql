ALTER TABLE "password_unlock" ADD COLUMN "endorsement_generation" integer;--> statement-breakpoint
ALTER TABLE "password_unlock" ADD COLUMN "endorsement_signature" "bytea";