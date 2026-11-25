-- Every server starts with one default plan that turns everything on with no limits, which is
-- what a self-hosted server wants. Cilica Cloud edits plans from the dashboard.
INSERT INTO plan (id, name, description, features, quotas, is_default)
VALUES ('standard', 'Standard', 'Everything this server offers, with no limits.',
        '{"sync": true, "backup": true, "webEditor": true, "sharing": true, "transcription": true, "ai": true, "remoteTasks": true}',
        '{}', true)
ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint
-- At most one default plan
CREATE UNIQUE INDEX plan_single_default ON plan (is_default) WHERE is_default;
