\set ON_ERROR_STOP on
BEGIN READ ONLY;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_constraint WHERE connamespace='public'::regnamespace AND NOT convalidated) THEN
    RAISE EXCEPTION 'Unvalidated restored constraints';
  END IF;
  -- These reads fail if any expected table/column is missing from the dump.
  PERFORM 1 FROM users LIMIT 1;
  PERFORM 1 FROM sessions WHERE expires_at > now() LIMIT 1;
  PERFORM response_body FROM order_creations LIMIT 1;
  PERFORM response_body FROM order_closure_operations LIMIT 1;
  IF EXISTS (SELECT FROM orders o LEFT JOIN users u ON u.id=o.user_id WHERE u.id IS NULL)
     OR EXISTS (SELECT FROM sessions s LEFT JOIN users u ON u.id=s.user_id WHERE s.user_id IS NOT NULL AND u.id IS NULL)
     OR EXISTS (SELECT FROM order_creations c LEFT JOIN users u ON u.id=c.user_id WHERE u.id IS NULL)
     OR EXISTS (SELECT FROM order_closure_operations c LEFT JOIN users u ON u.id=c.user_id WHERE u.id IS NULL)
     OR EXISTS (SELECT FROM order_closures c LEFT JOIN orders o ON o.id=c.order_id WHERE o.id IS NULL) THEN
    RAISE EXCEPTION 'Restored ownership or operation relationships are invalid';
  END IF;
END $$;
ROLLBACK;
