-- Match orders: unconstrained NUMERIC and backend-assigned millisecond timestamps.
CREATE TABLE "order_closures" (
    "order_id" BIGINT NOT NULL,
    "close_price" DECIMAL NOT NULL,
    "close_time" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "order_closures_pkey" PRIMARY KEY ("order_id"),
    CONSTRAINT "order_closures_close_price_check" CHECK (close_price > 0 AND close_price < 'Infinity'::numeric),
    CONSTRAINT "order_closures_close_time_check" CHECK (isfinite(close_time)),
    CONSTRAINT "order_closures_order_fk" FOREIGN KEY ("order_id")
      REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE RESTRICT
);

CREATE TABLE "order_closure_operations" (
    "scope" TEXT NOT NULL,
    "key" UUID NOT NULL,
    "request_hash" TEXT NOT NULL,
    "status_code" SMALLINT,
    "response_body" JSONB,
    "order_id" BIGINT,
    CONSTRAINT "order_closure_operations_pkey" PRIMARY KEY ("scope", "key"),
    CONSTRAINT "order_closure_operations_request_hash_check" CHECK ("request_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "order_closure_operations_result_check" CHECK (
      ("status_code" IS NULL AND "response_body" IS NULL AND "order_id" IS NULL)
      OR ("status_code" IS NOT NULL AND "status_code" = 201 AND "response_body" IS NOT NULL AND "order_id" IS NOT NULL)
    ),
    CONSTRAINT "order_closure_operations_closure_fk" FOREIGN KEY ("order_id")
      REFERENCES "order_closures"("order_id") ON DELETE CASCADE ON UPDATE RESTRICT
);

CREATE UNIQUE INDEX "order_closure_operations_order_id_key" ON "order_closure_operations"("order_id");
