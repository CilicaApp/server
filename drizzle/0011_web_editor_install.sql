CREATE TABLE "web_editor_install" (
	"id" text PRIMARY KEY NOT NULL,
	"version" text,
	"sha256" text,
	"size" integer,
	"installed_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	"latest_version" text,
	"task" text,
	"task_id" text,
	"task_started_at" timestamp with time zone,
	"result" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
