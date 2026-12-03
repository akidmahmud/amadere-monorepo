-- Recovery: which staff member is chasing an abandoned cart.
ALTER TABLE "incomplete_orders" ADD COLUMN "assigned_admin_id" INTEGER;
CREATE INDEX "incomplete_orders_assigned_admin_id_idx" ON "incomplete_orders"("assigned_admin_id");
