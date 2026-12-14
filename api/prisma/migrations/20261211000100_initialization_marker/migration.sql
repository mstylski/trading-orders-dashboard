CREATE TABLE app_initializations (
  name text PRIMARY KEY,
  completed_at timestamptz NOT NULL DEFAULT now()
);
