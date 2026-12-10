-- Apply only to a configured Supabase project, after the PRC migrations.
BEGIN;
CREATE ROLE prc_reveal_listener NOLOGIN NOINHERIT;
GRANT prc_reveal_listener TO supabase_realtime_admin;
GRANT USAGE ON SCHEMA realtime TO prc_reveal_listener;
GRANT SELECT ON realtime.messages TO prc_reveal_listener;
CREATE POLICY prc_reveal_receive ON realtime.messages FOR SELECT TO prc_reveal_listener
USING (extension = 'broadcast' AND topic = realtime.topic() AND realtime.topic() = (current_setting('request.jwt.claims',true)::jsonb->>'prc_topic'));
-- Restrictive guards retain the boundary even alongside unrelated permissive policies.
CREATE POLICY prc_reveal_scope ON realtime.messages AS RESTRICTIVE FOR SELECT TO PUBLIC
USING (CASE WHEN current_user = 'prc_reveal_listener'
  THEN extension = 'broadcast' AND topic = realtime.topic() AND realtime.topic() = (current_setting('request.jwt.claims',true)::jsonb->>'prc_topic')
  ELSE coalesce(realtime.topic(),'') NOT LIKE 'prc:reveal:%' AND topic NOT LIKE 'prc:reveal:%' END);
CREATE POLICY prc_reveal_no_client_send ON realtime.messages AS RESTRICTIVE FOR INSERT TO PUBLIC
WITH CHECK (current_user <> 'prc_reveal_listener' AND coalesce(realtime.topic(),'') NOT LIKE 'prc:reveal:%' AND topic NOT LIKE 'prc:reveal:%');

CREATE FUNCTION prc_private.signal_reveal() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = '' AS $$
DECLARE target uuid;
BEGIN
  IF TG_TABLE_NAME = 'launches' THEN
    IF NEW.role <> 'students' OR NEW.case_snapshot->'studentWorkflow'->>'deliveryMode' IS DISTINCT FROM 'synchronous'
      OR (OLD.reveals, OLD.status) IS NOT DISTINCT FROM (NEW.reveals, NEW.status) THEN RETURN NULL; END IF;
    target := NEW.id;
  ELSE
    IF (OLD.current_position, OLD.status) IS NOT DISTINCT FROM (NEW.current_position, NEW.status)
      OR OLD.delivery_mode <> 'synchronous' OR OLD.role <> 'students' THEN RETURN NULL; END IF;
    SELECT launch_id INTO target FROM prc_private.teaching_session_cases WHERE session_id=OLD.id AND position=OLD.current_position;
  END IF;
  IF target IS NOT NULL THEN
    PERFORM realtime.send(jsonb_build_object('id',gen_random_uuid()), 'changed', 'prc:reveal:' || target, true);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'PRC reveal signal unavailable; HTTP reconciliation remains active';
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION prc_private.signal_reveal() FROM PUBLIC;
CREATE TRIGGER prc_launch_reveal AFTER UPDATE OF status,reveals ON prc_private.launches
FOR EACH ROW EXECUTE FUNCTION prc_private.signal_reveal();
CREATE TRIGGER prc_session_reveal AFTER UPDATE OF status,current_position ON prc_private.teaching_sessions
FOR EACH ROW EXECUTE FUNCTION prc_private.signal_reveal();
COMMIT;
