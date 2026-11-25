-- sync_record and sync_doc_update are hash-partitioned by space (16 partitions), so the largest
-- tables can be vacuumed, indexed and moved piece by piece as Cilica Cloud grows.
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
	"epoch" integer DEFAULT 0 NOT NULL,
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
CREATE TABLE "space_sync" (
	"space_id" uuid PRIMARY KEY NOT NULL,
	"change" bigint DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_blob" (
	"id" uuid PRIMARY KEY NOT NULL,
	"space_id" uuid NOT NULL,
	"size" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"author_device" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_doc" (
	"id" uuid PRIMARY KEY NOT NULL,
	"space_id" uuid NOT NULL,
	"seq" bigint DEFAULT 0 NOT NULL,
	"snapshot_seq" bigint DEFAULT 0 NOT NULL,
	"snapshot" "bytea",
	"snapshot_blob" text,
	"snapshot_bytes" integer DEFAULT 0 NOT NULL,
	"log_bytes" bigint DEFAULT 0 NOT NULL,
	"change" bigint NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_doc_update" (
	"space_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"seq" bigint NOT NULL,
	"envelope" "bytea" NOT NULL,
	"author_device" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_doc_update_space_id_doc_id_seq_pk" PRIMARY KEY("space_id","doc_id","seq")
) PARTITION BY HASH ("space_id");
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p0" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 0);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p1" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 1);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p2" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 2);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p3" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 3);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p4" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 4);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p5" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 5);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p6" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 6);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p7" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 7);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p8" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 8);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p9" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 9);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p10" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 10);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p11" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 11);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p12" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 12);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p13" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 13);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p14" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 14);
--> statement-breakpoint
CREATE TABLE "sync_doc_update_p15" PARTITION OF "sync_doc_update" FOR VALUES WITH (MODULUS 16, REMAINDER 15);
--> statement-breakpoint
CREATE TABLE "sync_record" (
	"space_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"change" bigint NOT NULL,
	"envelope" "bytea" NOT NULL,
	"tombstone" boolean DEFAULT false NOT NULL,
	"author_device" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_record_space_id_id_pk" PRIMARY KEY("space_id","id")
) PARTITION BY HASH ("space_id");
--> statement-breakpoint
CREATE TABLE "sync_record_p0" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 0);
--> statement-breakpoint
CREATE TABLE "sync_record_p1" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 1);
--> statement-breakpoint
CREATE TABLE "sync_record_p2" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 2);
--> statement-breakpoint
CREATE TABLE "sync_record_p3" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 3);
--> statement-breakpoint
CREATE TABLE "sync_record_p4" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 4);
--> statement-breakpoint
CREATE TABLE "sync_record_p5" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 5);
--> statement-breakpoint
CREATE TABLE "sync_record_p6" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 6);
--> statement-breakpoint
CREATE TABLE "sync_record_p7" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 7);
--> statement-breakpoint
CREATE TABLE "sync_record_p8" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 8);
--> statement-breakpoint
CREATE TABLE "sync_record_p9" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 9);
--> statement-breakpoint
CREATE TABLE "sync_record_p10" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 10);
--> statement-breakpoint
CREATE TABLE "sync_record_p11" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 11);
--> statement-breakpoint
CREATE TABLE "sync_record_p12" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 12);
--> statement-breakpoint
CREATE TABLE "sync_record_p13" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 13);
--> statement-breakpoint
CREATE TABLE "sync_record_p14" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 14);
--> statement-breakpoint
CREATE TABLE "sync_record_p15" PARTITION OF "sync_record" FOR VALUES WITH (MODULUS 16, REMAINDER 15);
--> statement-breakpoint
ALTER TABLE "account_key" ADD CONSTRAINT "account_key_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device" ADD CONSTRAINT "device_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_approval" ADD CONSTRAINT "device_approval_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_wrap" ADD CONSTRAINT "recovery_wrap_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space" ADD CONSTRAINT "space_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_epoch_chain" ADD CONSTRAINT "space_epoch_chain_space_id_space_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."space"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_grant" ADD CONSTRAINT "space_grant_space_id_space_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."space"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_grant" ADD CONSTRAINT "space_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_sync" ADD CONSTRAINT "space_sync_space_id_space_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."space"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_blob" ADD CONSTRAINT "sync_blob_space_id_space_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."space"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_doc" ADD CONSTRAINT "sync_doc_space_id_space_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."space"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_user_id_index" ON "device" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "device_session_id_index" ON "device" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "device_approval_user_id_status_index" ON "device_approval" USING btree ("user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "space_one_personal" ON "space" USING btree ("owner_id") WHERE kind = 'personal';--> statement-breakpoint
CREATE UNIQUE INDEX "space_epoch_chain_space_id_epoch_index" ON "space_epoch_chain" USING btree ("space_id","epoch");--> statement-breakpoint
CREATE UNIQUE INDEX "space_grant_space_id_user_id_epoch_index" ON "space_grant" USING btree ("space_id","user_id","epoch");--> statement-breakpoint
CREATE INDEX "space_grant_user_id_index" ON "space_grant" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sync_blob_space_id_index" ON "sync_blob" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "sync_blob_status_created_at_index" ON "sync_blob" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "sync_doc_space_id_change_index" ON "sync_doc" USING btree ("space_id","change");--> statement-breakpoint
CREATE INDEX "sync_record_space_id_change_index" ON "sync_record" USING btree ("space_id","change");