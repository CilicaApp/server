CREATE TABLE "remote_task" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"runner_key_id" uuid NOT NULL,
	"sealed_key" text NOT NULL,
	"key_epoch" integer NOT NULL,
	"scope_tag" "bytea" NOT NULL,
	"schedule" jsonb NOT NULL,
	"time_zone" text NOT NULL,
	"model" text,
	"next_run_at" timestamp with time zone NOT NULL,
	"last_scheduled_at" timestamp with time zone,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "remote_task_run" (
	"id" uuid PRIMARY KEY NOT NULL,
	"task_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"error_code" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"envelope" "bytea",
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_key" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key_id" text NOT NULL,
	"enc_pk" "bytea" NOT NULL,
	"sign_pk" "bytea" NOT NULL,
	"sealed_secret" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "runner_key_keyId_unique" UNIQUE("key_id")
);
--> statement-breakpoint
CREATE TABLE "runner_node" (
	"id" text PRIMARY KEY NOT NULL,
	"version" text,
	"problem" text,
	"running" integer DEFAULT 0 NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "remote_task" ADD CONSTRAINT "remote_task_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "remote_task" ADD CONSTRAINT "remote_task_runner_key_id_runner_key_id_fk" FOREIGN KEY ("runner_key_id") REFERENCES "public"."runner_key"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "remote_task_run" ADD CONSTRAINT "remote_task_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "remote_task_next_run_at_index" ON "remote_task" USING btree ("next_run_at");--> statement-breakpoint
CREATE INDEX "remote_task_user_id_index" ON "remote_task" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "remote_task_run_user_id_delivered_at_index" ON "remote_task_run" USING btree ("user_id","delivered_at");--> statement-breakpoint
CREATE INDEX "remote_task_run_status_created_at_index" ON "remote_task_run" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "remote_task_run_task_id_index" ON "remote_task_run" USING btree ("task_id");