CREATE TABLE "key_relay" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"sealed" "bytea",
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "passkey_unlock" (
	"passkey_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"public_key" "bytea" NOT NULL,
	"certificate" "bytea" NOT NULL,
	"wrap" "bytea" NOT NULL,
	"generation" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "account_key" ADD COLUMN "rotation_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "key_relay" ADD CONSTRAINT "key_relay_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkey_unlock" ADD CONSTRAINT "passkey_unlock_passkey_id_passkey_id_fk" FOREIGN KEY ("passkey_id") REFERENCES "public"."passkey"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkey_unlock" ADD CONSTRAINT "passkey_unlock_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "key_relay_user_id_index" ON "key_relay" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "key_relay_expires_at_index" ON "key_relay" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "passkey_unlock_user_id_index" ON "passkey_unlock" USING btree ("user_id");