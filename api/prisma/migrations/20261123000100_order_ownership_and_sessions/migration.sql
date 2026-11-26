BEGIN;

CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  login TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL
);

-- This Argon2id hash was generated from discarded random bytes. Provision the
-- demo accounts from configuration after deployment, including on existing DBs.
INSERT INTO users (login, password_hash)
VALUES ('demo-a', '$argon2id$v=19$m=65536,t=3,p=4$DbG0zK3OMZ3aeQbc/Ck82w$qbsqleDDqh38G/QJR30RdXlnibY+QvGJMTzaV+qGrHU');

ALTER TABLE orders ADD COLUMN user_id integer;
ALTER TABLE order_closures ADD COLUMN user_id integer;
ALTER TABLE order_creations ADD COLUMN user_id integer;
ALTER TABLE order_closure_operations ADD COLUMN user_id integer;

UPDATE orders SET user_id = (SELECT id FROM users WHERE login = 'demo-a');
UPDATE order_closures c SET user_id = o.user_id FROM orders o WHERE o.id = c.order_id;
UPDATE order_creations r SET user_id = o.user_id FROM orders o WHERE o.id = r.order_id;
UPDATE order_closure_operations r SET user_id = c.user_id FROM order_closures c WHERE c.order_id = r.order_id;

DO $$
BEGIN
  IF EXISTS (SELECT FROM orders WHERE user_id IS NULL)
     OR EXISTS (SELECT FROM order_closures WHERE user_id IS NULL)
     OR EXISTS (SELECT FROM order_creations WHERE user_id IS NULL OR response_body->'data'->>'id' IS DISTINCT FROM order_id::text)
     OR EXISTS (SELECT FROM order_closure_operations WHERE user_id IS NULL OR response_body->'data'->>'id' IS DISTINCT FROM order_id::text) THEN
    RAISE EXCEPTION 'Cannot determine a consistent owner for every historical order and operation';
  END IF;
END $$;

ALTER TABLE orders ALTER COLUMN user_id SET NOT NULL,
  ADD CONSTRAINT orders_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT orders_user_id_id_key UNIQUE (user_id, id);
ALTER TABLE order_creations ALTER COLUMN user_id SET NOT NULL,
  DROP CONSTRAINT order_creations_pkey, ADD PRIMARY KEY (user_id, scope, key),
  ADD CONSTRAINT order_creations_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  DROP CONSTRAINT order_creations_order_fk,
  ADD CONSTRAINT order_creations_order_fk FOREIGN KEY (user_id, order_id) REFERENCES orders(user_id, id) ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE order_closures ALTER COLUMN user_id SET NOT NULL,
  ADD CONSTRAINT order_closures_user_id_order_id_key UNIQUE (user_id, order_id),
  DROP CONSTRAINT order_closures_order_fk,
  ADD CONSTRAINT order_closures_order_fk FOREIGN KEY (user_id, order_id) REFERENCES orders(user_id, id) ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE order_closure_operations ALTER COLUMN user_id SET NOT NULL,
  DROP CONSTRAINT order_closure_operations_pkey, ADD PRIMARY KEY (user_id, scope, key),
  ADD CONSTRAINT order_closure_operations_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  DROP CONSTRAINT order_closure_operations_closure_fk,
  ADD CONSTRAINT order_closure_operations_closure_fk FOREIGN KEY (user_id, order_id) REFERENCES order_closures(user_id, order_id) ON DELETE CASCADE ON UPDATE RESTRICT;

DROP INDEX order_creations_order_id_key;
DROP INDEX order_closure_operations_order_id_key;
CREATE UNIQUE INDEX order_creations_user_id_order_id_key ON order_creations(user_id, order_id);
CREATE UNIQUE INDEX order_closure_operations_user_id_order_id_key ON order_closure_operations(user_id, order_id);

CREATE TABLE sessions (
  digest TEXT PRIMARY KEY,
  csrf_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX sessions_expires_at_idx ON sessions(expires_at);

COMMIT;
