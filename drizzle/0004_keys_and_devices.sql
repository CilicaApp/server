CREATE TABLE "account_key" (
	"user_id" text PRIMARY KEY NOT NULL,
	"sign_pk" "bytea" NOT NULL,
	"enc_pk" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"platform" text NOT NULL,
	"sign_pk" "bytea" NOT NULL,
	"enc_pk" "bytea" NOT NULL,
	"certificate" "bytea" NOT NULL,
	"certified_at_ms" bigint NOT NULL,
	"session_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "device_approval" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"device_id" uuid NOT NULL,
	"name" text NOT NULL,
	"platform" text NOT NULL,
	"sign_pk" "bytea" NOT NULL,
	"enc_pk" "bytea" NOT NULL,
	"session_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"sealed_account_keys" "bytea",
	"certificate" "bytea",
	"certified_at_ms" bigint,
	"approved_by" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recovery_wrap" (
	"user_id" text PRIMARY KEY NOT NULL,
	"wrapped" "bytea" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "space" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"owner_id" text NOT NULL,
	"epoch" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "space_epoch_chain" (
	"space_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"wrapped_previous" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "space_grant" (
	"space_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"role" smallint NOT NULL,
	"wrapped" "bytea" NOT NULL,
	"granted_by" uuid NOT NULL,
	"signature" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account_key" ADD CONSTRAINT "account_key_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device" ADD CONSTRAINT "device_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_approval" ADD CONSTRAINT "device_approval_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_wrap" ADD CONSTRAINT "recovery_wrap_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space" ADD CONSTRAINT "space_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_epoch_chain" ADD CONSTRAINT "space_epoch_chain_space_id_space_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."space"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_grant" ADD CONSTRAINT "space_grant_space_id_space_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."space"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_grant" ADD CONSTRAINT "space_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_user_id_index" ON "device" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "device_session_id_index" ON "device" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "device_approval_user_id_status_index" ON "device_approval" USING btree ("user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "space_one_personal" ON "space" USING btree ("owner_id") WHERE kind = 'personal';--> statement-breakpoint
CREATE UNIQUE INDEX "space_epoch_chain_space_id_epoch_index" ON "space_epoch_chain" USING btree ("space_id","epoch");--> statement-breakpoint
CREATE UNIQUE INDEX "space_grant_space_id_user_id_epoch_index" ON "space_grant" USING btree ("space_id","user_id","epoch");--> statement-breakpoint
CREATE INDEX "space_grant_user_id_index" ON "space_grant" USING btree ("user_id");