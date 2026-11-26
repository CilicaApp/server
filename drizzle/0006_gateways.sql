-- usage_event is range-partitioned by month on "at", so the metering ledger can be maintained and
-- archived a month at a time. Housekeeping creates each coming month's partition ahead of time
-- (Metering.ensurePartitions); the default partition only catches rows if that ever falls behind.
CREATE TABLE "ai_model" (
	"id" text PRIMARY KEY NOT NULL,
	"provider_id" uuid NOT NULL,
	"upstream_model" text NOT NULL,
	"display_name" text NOT NULL,
	"input_credits_per_m_tok" integer DEFAULT 0 NOT NULL,
	"output_credits_per_m_tok" integer DEFAULT 0 NOT NULL,
	"context_window" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_provider" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"api_key" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transcription_provider" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"base_url" text,
	"api_key" text,
	"model" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"credits_per_hour" integer,
	"max_concurrent" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_event" (
	"id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"feature" text NOT NULL,
	"resource" text NOT NULL,
	"units" bigint NOT NULL,
	"credits" bigint NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_event_id_at_pk" PRIMARY KEY("id","at")
) PARTITION BY RANGE ("at");
--> statement-breakpoint
CREATE TABLE "usage_event_y2026m11" PARTITION OF "usage_event" FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE "usage_event_y2026m12" PARTITION OF "usage_event" FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE "usage_event_y2027m01" PARTITION OF "usage_event" FOR VALUES FROM ('2027-01-01 00:00:00+00') TO ('2027-02-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE "usage_event_y2027m02" PARTITION OF "usage_event" FOR VALUES FROM ('2027-02-01 00:00:00+00') TO ('2027-03-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE "usage_event_default" PARTITION OF "usage_event" DEFAULT;
--> statement-breakpoint
CREATE TABLE "usage_threshold" (
	"user_id" text NOT NULL,
	"feature" text NOT NULL,
	"period" text NOT NULL,
	"percent" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_threshold_user_id_feature_period_percent_pk" PRIMARY KEY("user_id","feature","period","percent")
);
--> statement-breakpoint
ALTER TABLE "ai_model" ADD CONSTRAINT "ai_model_provider_id_ai_provider_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."ai_provider"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_event" ADD CONSTRAINT "usage_event_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_threshold" ADD CONSTRAINT "usage_threshold_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_model_provider_id_index" ON "ai_model" USING btree ("provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "transcription_provider_single_default" ON "transcription_provider" USING btree ("is_default") WHERE "transcription_provider"."is_default";--> statement-breakpoint
CREATE INDEX "usage_event_user_id_feature_at_index" ON "usage_event" USING btree ("user_id","feature","at");