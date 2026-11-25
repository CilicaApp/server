-- The audit log is append-only: refuse every UPDATE and DELETE, whoever runs it.
-- Old entries leave only through retention (TRUNCATE of whole time ranges by the operator).
CREATE FUNCTION audit_event_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'The audit log is append-only.';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_event_no_change
  BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION audit_event_immutable();
