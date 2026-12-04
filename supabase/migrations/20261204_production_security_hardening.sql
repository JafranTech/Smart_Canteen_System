-- ==============================================================================
-- Migration: Production Security Hardening (Problems 1-5)
-- Fixes:
--   1. Server-authoritative checkout_sessions + finalize_paid_order RPC
--   2. Razorpay order/payment uniqueness & replay protection
--   3. Trusted get_my_role() (profiles only), profile role guard, & fixed RLS
--   4. Atomic two-step QR scan-lock (claim_qr_scan, release_qr_scan_lock) &
--      atomic delivery (deliver_scanned_order)
--   5. Stock RPC access restriction (service_role only for decrement/increment)
-- ==============================================================================

-- ─── 1. Fix get_my_role() — Read strictly from trusted profiles table ────────
CREATE OR REPLACE FUNCTION public.get_my_role()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  db_role text;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT role INTO db_role FROM public.profiles WHERE id = auth.uid();
  RETURN COALESCE(db_role, 'student');
END;
$$;

-- ─── 2. Harden handle_new_user() & block self-promotion on profiles ──────────
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  assigned_role text;
BEGIN
  -- Ignore user-supplied raw_user_meta_data->>'role'; only trust server-only app_metadata
  assigned_role := COALESCE(NEW.raw_app_meta_data->>'role', 'student');
  IF assigned_role NOT IN ('student', 'staff', 'admin') THEN
    assigned_role := 'student';
  END IF;

  INSERT INTO public.profiles (id, email, name, role, college_id)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(
      NULLIF(trim(NEW.raw_user_meta_data->>'full_name'), ''),
      NULLIF(trim(NEW.raw_user_meta_data->>'name'), ''),
      split_part(NEW.email, '@', 1),
      'User'
    ),
    assigned_role,
    split_part(NEW.email, '@', 1)
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_guard_profile_role_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NEW.role IS DISTINCT FROM OLD.role THEN
    IF public.get_my_role() <> 'admin' THEN
      RAISE EXCEPTION 'Unauthorized: role cannot be modified by user';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_profile_role_update_trg ON public.profiles;
CREATE TRIGGER guard_profile_role_update_trg
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_guard_profile_role_update();

-- ─── 3. Extend orders table for payment binding & scan-locking ───────────────
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS razorpay_order_id   text,
  ADD COLUMN IF NOT EXISTS razorpay_payment_id text,
  ADD COLUMN IF NOT EXISTS payment_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS scan_locked_by      uuid,
  ADD COLUMN IF NOT EXISTS scan_locked_at      timestamptz,
  ADD COLUMN IF NOT EXISTS collected_by        uuid,
  ADD COLUMN IF NOT EXISTS collected_at        timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_razorpay_order_id
  ON public.orders(razorpay_order_id)
  WHERE razorpay_order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_razorpay_payment_id
  ON public.orders(razorpay_payment_id)
  WHERE razorpay_payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_scan_locked_by
  ON public.orders(scan_locked_by)
  WHERE scan_locked_by IS NOT NULL;

-- ─── 4. Server-authoritative checkout_sessions table (service_role only) ─────
CREATE TABLE IF NOT EXISTS public.checkout_sessions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id        uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  razorpay_order_id text NOT NULL UNIQUE,
  items             jsonb NOT NULL,
  total_amount      numeric(10, 2) NOT NULL CHECK (total_amount > 0),
  amount_paise      integer NOT NULL CHECK (amount_paise > 0),
  currency          text NOT NULL DEFAULT 'INR',
  status            text NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'completed', 'failed')),
  order_id          uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz
);

ALTER TABLE public.checkout_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.checkout_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.checkout_sessions TO service_role;

-- ─── 5. Harden orders triggers (insert defaults & update guards) ─────────────
CREATE OR REPLACE FUNCTION public.trg_enforce_order_insert_defaults()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  caller_role text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    SELECT role INTO caller_role FROM public.profiles WHERE id = auth.uid();
    IF COALESCE(caller_role, 'student') = 'student' THEN
      NEW.student_id          := auth.uid();
      NEW.status              := 'pending';
      NEW.qr_scanned_count    := 0;
      NEW.razorpay_order_id   := NULL;
      NEW.razorpay_payment_id := NULL;
      NEW.payment_verified_at := NULL;
      NEW.scan_locked_by      := NULL;
      NEW.scan_locked_at      := NULL;
      NEW.collected_by        := NULL;
      NEW.collected_at        := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_order_insert_defaults_trg ON public.orders;
CREATE TRIGGER enforce_order_insert_defaults_trg
  BEFORE INSERT ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_enforce_order_insert_defaults();

CREATE OR REPLACE FUNCTION public.trg_guard_order_updates()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  caller_role text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    SELECT role INTO caller_role FROM public.profiles WHERE id = auth.uid();

    IF caller_role = 'staff' THEN
      IF NEW.student_id IS DISTINCT FROM OLD.student_id THEN
        RAISE EXCEPTION 'Staff cannot modify student_id on orders';
      END IF;
      IF NEW.total_amount IS DISTINCT FROM OLD.total_amount THEN
        RAISE EXCEPTION 'Staff cannot modify total_amount on orders';
      END IF;
      IF NEW.qr_token IS DISTINCT FROM OLD.qr_token THEN
        RAISE EXCEPTION 'Staff cannot modify qr_token on orders';
      END IF;
      IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Staff cannot modify created_at on orders';
      END IF;
      IF NEW.razorpay_order_id IS DISTINCT FROM OLD.razorpay_order_id
         OR NEW.razorpay_payment_id IS DISTINCT FROM OLD.razorpay_payment_id
         OR NEW.payment_verified_at IS DISTINCT FROM OLD.payment_verified_at THEN
        RAISE EXCEPTION 'Staff cannot modify payment fields on orders';
      END IF;
      IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF NOT (OLD.status IN ('paid', 'ready') AND NEW.status = 'collected') THEN
          RAISE EXCEPTION 'Invalid status transition by staff: cannot transition from % to %', OLD.status, NEW.status;
        END IF;
      END IF;
    ELSIF COALESCE(caller_role, 'student') = 'student' THEN
      RAISE EXCEPTION 'Students cannot update orders';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_order_updates_trg ON public.orders;
CREATE TRIGGER guard_order_updates_trg
  BEFORE UPDATE ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_guard_order_updates();

-- ─── 6. Fix RLS policies across profiles, orders, order_items, fraud_logs ───
-- profiles: users can see own; staff/admin can see profiles for order/fraud display
DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
CREATE POLICY "Users can view own profile"
ON public.profiles FOR SELECT
TO authenticated
USING (auth.uid() = id);

DROP POLICY IF EXISTS "Admin can view all profiles" ON public.profiles;
DROP POLICY IF EXISTS "Staff can view student profiles" ON public.profiles;
DROP POLICY IF EXISTS "Staff and admin can view all profiles" ON public.profiles;
CREATE POLICY "Staff and admin can view all profiles"
ON public.profiles FOR SELECT
TO authenticated
USING (public.get_my_role() IN ('staff', 'admin'));

DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
CREATE POLICY "Users can update own profile"
ON public.profiles FOR UPDATE
TO authenticated
USING (auth.uid() = id)
WITH CHECK (auth.uid() = id);

-- orders: fix student SELECT leak (remove "OR get_my_role() = 'student'")
DROP POLICY IF EXISTS "Students can view own orders" ON public.orders;
CREATE POLICY "Students can view own orders"
ON public.orders FOR SELECT
TO authenticated
USING (auth.uid() = student_id);

DROP POLICY IF EXISTS "Staff can view active orders" ON public.orders;
DROP POLICY IF EXISTS "Staff and admin can view all orders" ON public.orders;
CREATE POLICY "Staff and admin can view all orders"
ON public.orders FOR SELECT
TO authenticated
USING (public.get_my_role() IN ('staff', 'admin'));

DROP POLICY IF EXISTS "Students can create orders" ON public.orders;
CREATE POLICY "Students can create orders"
ON public.orders FOR INSERT
TO authenticated
WITH CHECK (
  (public.get_my_role() = 'student') AND
  (auth.uid() = student_id) AND
  (status = 'pending') AND
  (qr_scanned_count = 0)
);

-- Disallow direct client UPDATE on orders; all transitions go through atomic RPCs/Edge Functions
DROP POLICY IF EXISTS "Staff can update order status" ON public.orders;

DROP POLICY IF EXISTS "Admin can delete orders" ON public.orders;
CREATE POLICY "Admin can delete orders"
ON public.orders FOR DELETE
TO authenticated
USING (public.get_my_role() = 'admin');

-- order_items: fix student SELECT leak (remove "OR get_my_role() = 'student'")
DROP POLICY IF EXISTS "Students can view own order items" ON public.order_items;
CREATE POLICY "Students can view own order items"
ON public.order_items FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.id = order_items.order_id AND o.student_id = auth.uid()
  )
);

DROP POLICY IF EXISTS "Staff can view all order items" ON public.order_items;
DROP POLICY IF EXISTS "Staff and admin can view all order items" ON public.order_items;
CREATE POLICY "Staff and admin can view all order items"
ON public.order_items FOR SELECT
TO authenticated
USING (public.get_my_role() IN ('staff', 'admin'));

DROP POLICY IF EXISTS "Students can create order items" ON public.order_items;
CREATE POLICY "Students can create order items"
ON public.order_items FOR INSERT
TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.id = order_items.order_id
      AND o.student_id = auth.uid()
      AND o.status = 'pending'
  )
);

DROP POLICY IF EXISTS "Admin can delete order items" ON public.order_items;
CREATE POLICY "Admin can delete order items"
ON public.order_items FOR DELETE
TO authenticated
USING (public.get_my_role() = 'admin');

-- fraud_logs: only admin reads; staff/admin/service can insert
DROP POLICY IF EXISTS "Admin can read all fraud logs" ON public.fraud_logs;
CREATE POLICY "Admin can read all fraud logs"
ON public.fraud_logs FOR SELECT
TO authenticated
USING (public.get_my_role() = 'admin');

DROP POLICY IF EXISTS "Staff can create fraud logs" ON public.fraud_logs;
CREATE POLICY "Staff can create fraud logs"
ON public.fraud_logs FOR INSERT
TO authenticated
WITH CHECK (public.get_my_role() IN ('staff', 'admin'));

-- ─── 7. Restrict stock mutation RPCs to service_role & admin ─────────────────
DO $$
DECLARE
  fn_sig text;
BEGIN
  FOR fn_sig IN
    SELECT p.oid::regprocedure::text
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('decrement_stock', 'increment_stock')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn_sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn_sig);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.add_today_extra_stock(item_id uuid, extra_qty integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_today date := CURRENT_DATE;
  v_reset_dt date;
  v_limit integer;
  v_extra integer;
  v_qty   integer;
BEGIN
  IF auth.uid() IS NOT NULL AND public.get_my_role() <> 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: admin role required';
  END IF;

  SELECT daily_stock_limit, daily_extra_stock, stock_quantity, stock_reset_date
  INTO   v_limit, v_extra, v_qty, v_reset_dt
  FROM   public.menu_items
  WHERE  id = item_id
  FOR UPDATE;

  IF v_reset_dt < v_today THEN
    v_qty      := v_limit;
    v_extra    := 0;
    v_reset_dt := v_today;
  END IF;

  IF extra_qty < 0 AND (v_extra + extra_qty) < 0 THEN
    RAISE EXCEPTION 'Cannot reduce extra stock below 0';
  END IF;

  UPDATE public.menu_items
  SET daily_extra_stock = GREATEST(v_extra + extra_qty, 0),
      stock_quantity    = GREATEST(v_qty + extra_qty, 0),
      stock_reset_date  = v_reset_dt,
      updated_at        = now()
  WHERE id = item_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_daily_stock()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND public.get_my_role() <> 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: admin role required';
  END IF;

  UPDATE public.menu_items
  SET stock_quantity    = daily_stock_limit,
      daily_extra_stock = 0,
      stock_reset_date  = CURRENT_DATE,
      updated_at        = now()
  WHERE stock_reset_date < CURRENT_DATE;
END;
$$;

-- ─── 8. Atomic Order Finalization RPC (for verify-razorpay-payment & webhook) ─
CREATE OR REPLACE FUNCTION public.finalize_paid_order(
  p_razorpay_order_id   text,
  p_razorpay_payment_id text,
  p_qr_token            text,
  p_student_id          uuid DEFAULT NULL,
  p_order_id            uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_session        public.checkout_sessions%ROWTYPE;
  v_existing_order public.orders%ROWTYPE;
  v_new_order_id   uuid;
  v_item           jsonb;
  v_menu_row       public.menu_items%ROWTYPE;
  v_item_id        uuid;
  v_qty            integer;
BEGIN
  IF p_razorpay_order_id IS NULL OR trim(p_razorpay_order_id) = ''
     OR p_razorpay_payment_id IS NULL OR trim(p_razorpay_payment_id) = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_params', 'message', 'Missing Razorpay identifiers');
  END IF;

  -- Lock checkout session row to serialize concurrent verify + webhook calls
  SELECT * INTO v_session
  FROM public.checkout_sessions
  WHERE razorpay_order_id = p_razorpay_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'session_not_found', 'message', 'Checkout session not found for Razorpay order');
  END IF;

  IF p_student_id IS NOT NULL AND v_session.student_id <> p_student_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'student_mismatch', 'message', 'Order does not belong to authenticated user');
  END IF;

  -- Check if payment or order ID was already used
  SELECT * INTO v_existing_order
  FROM public.orders
  WHERE razorpay_payment_id = p_razorpay_payment_id
     OR razorpay_order_id = p_razorpay_order_id
  LIMIT 1;

  IF FOUND THEN
    IF v_existing_order.razorpay_order_id = p_razorpay_order_id
       AND v_existing_order.razorpay_payment_id = p_razorpay_payment_id
       AND v_existing_order.student_id = v_session.student_id THEN
      RETURN jsonb_build_object(
        'ok', true,
        'idempotent', true,
        'order_id', v_existing_order.id,
        'qr_token', v_existing_order.qr_token
      );
    END IF;

    RETURN jsonb_build_object(
      'ok', false,
      'code', 'payment_conflict',
      'message', 'Payment has already been applied to another order'
    );
  END IF;

  IF v_session.status = 'completed' AND v_session.order_id IS NOT NULL THEN
    SELECT * INTO v_existing_order FROM public.orders WHERE id = v_session.order_id;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'ok', true,
        'idempotent', true,
        'order_id', v_existing_order.id,
        'qr_token', v_existing_order.qr_token
      );
    END IF;
  END IF;

  -- Phase 1: Lock and validate stock for ALL items in deterministic UUID order (deadlock-free)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(v_session.items) AS elem
    ORDER BY (elem->>'menu_item_id')::uuid
  LOOP
    v_item_id := (v_item->>'menu_item_id')::uuid;
    v_qty     := (v_item->>'quantity')::integer;

    SELECT * INTO v_menu_row
    FROM public.menu_items
    WHERE id = v_item_id
    FOR UPDATE;

    IF NOT FOUND OR v_menu_row.is_available IS DISTINCT FROM true THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'item_unavailable',
        'message', format('"%s" is no longer available.', COALESCE(v_item->>'name', 'Item'))
      );
    END IF;

    -- Handle new-day daily stock auto-reset identically to decrement_stock()
    IF v_menu_row.stock_reset_date < CURRENT_DATE THEN
      UPDATE public.menu_items
      SET stock_quantity    = daily_stock_limit,
          daily_extra_stock = 0,
          stock_reset_date  = CURRENT_DATE,
          updated_at        = now()
      WHERE id = v_item_id
      RETURNING * INTO v_menu_row;
    END IF;

    IF v_menu_row.stock_quantity < v_qty THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'out_of_stock',
        'message', format('Insufficient stock for "%s". Only %s left.', v_menu_row.name, v_menu_row.stock_quantity)
      );
    END IF;
  END LOOP;

  -- Phase 2: Deduct stock (all locks already held)
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(v_session.items) AS elem
    ORDER BY (elem->>'menu_item_id')::uuid
  LOOP
    v_item_id := (v_item->>'menu_item_id')::uuid;
    v_qty     := (v_item->>'quantity')::integer;

    UPDATE public.menu_items
    SET stock_quantity = stock_quantity - v_qty,
        updated_at     = now()
    WHERE id = v_item_id;
  END LOOP;

  -- Phase 3: Create paid order using authoritative session total
  v_new_order_id := COALESCE(p_order_id, gen_random_uuid());

  INSERT INTO public.orders (
    id,
    student_id,
    total_amount,
    status,
    qr_token,
    qr_scanned_count,
    razorpay_order_id,
    razorpay_payment_id,
    payment_verified_at
  ) VALUES (
    v_new_order_id,
    v_session.student_id,
    v_session.total_amount,
    'paid',
    p_qr_token,
    0,
    p_razorpay_order_id,
    p_razorpay_payment_id,
    now()
  );

  -- Phase 4: Insert order_items using authoritative unit prices
  INSERT INTO public.order_items (order_id, menu_item_id, quantity, unit_price)
  SELECT
    v_new_order_id,
    (elem->>'menu_item_id')::uuid,
    (elem->>'quantity')::integer,
    (elem->>'unit_price')::numeric(10, 2)
  FROM jsonb_array_elements(v_session.items) AS elem;

  -- Phase 5: Mark checkout session completed
  UPDATE public.checkout_sessions
  SET status       = 'completed',
      order_id     = v_new_order_id,
      completed_at = now()
  WHERE id = v_session.id;

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent', false,
    'order_id', v_new_order_id,
    'qr_token', p_qr_token
  );
END;
$$;

REVOKE ALL ON FUNCTION public.finalize_paid_order(text, text, text, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_paid_order(text, text, text, uuid, uuid) TO service_role;

-- ─── 9. Atomic Two-Step QR Scan-Lock & Delivery RPCs ─────────────────────────
CREATE OR REPLACE FUNCTION public.claim_qr_scan(
  p_order_id         uuid,
  p_staff_id         uuid,
  p_lock_ttl_seconds integer DEFAULT 60
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_order          public.orders%ROWTYPE;
  v_locked_by_name text;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  IF v_order.status = 'collected' OR v_order.qr_scanned_count >= 1 THEN
    INSERT INTO public.fraud_logs (order_id, reason, scanned_by, notes)
    VALUES (v_order.id, 'duplicate_scan', p_staff_id, 'Order was already collected previously');
    RETURN jsonb_build_object('outcome', 'duplicate_scan');
  END IF;

  IF v_order.created_at < now() - interval '8 hours' THEN
    UPDATE public.orders
    SET status         = 'cancelled',
        scan_locked_by = NULL,
        scan_locked_at = NULL
    WHERE id = v_order.id;

    INSERT INTO public.fraud_logs (order_id, reason, scanned_by, notes)
    VALUES (v_order.id, 'expired_order', p_staff_id, 'Order exceeded 8-hour pickup window');
    RETURN jsonb_build_object('outcome', 'expired_order');
  END IF;

  IF v_order.status NOT IN ('paid', 'ready') THEN
    INSERT INTO public.fraud_logs (order_id, reason, scanned_by, notes)
    VALUES (v_order.id, 'invalid_qr', p_staff_id, format('Invalid order status: %s', v_order.status));
    RETURN jsonb_build_object('outcome', 'invalid_status');
  END IF;

  -- Check if another staff member holds an unexpired delivery-stage lock
  IF v_order.scan_locked_by IS NOT NULL
     AND v_order.scan_locked_by <> p_staff_id
     AND v_order.scan_locked_at > now() - make_interval(secs => p_lock_ttl_seconds) THEN
    SELECT name INTO v_locked_by_name FROM public.profiles WHERE id = v_order.scan_locked_by;
    RETURN jsonb_build_object(
      'outcome', 'in_delivery',
      'locked_by', v_order.scan_locked_by,
      'locked_by_name', COALESCE(v_locked_by_name, 'Another staff member'),
      'locked_at', v_order.scan_locked_at
    );
  END IF;

  -- Claim lock atomically for this staff member
  UPDATE public.orders
  SET scan_locked_by = p_staff_id,
      scan_locked_at = now()
  WHERE id = v_order.id;

  RETURN jsonb_build_object('outcome', 'claimed');
END;
$$;

REVOKE ALL ON FUNCTION public.claim_qr_scan(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_qr_scan(uuid, uuid, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.release_qr_scan_lock(p_order_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_role text;
  v_rows integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN false;
  END IF;

  v_role := public.get_my_role();
  IF v_role NOT IN ('staff', 'admin') THEN
    RETURN false;
  END IF;

  UPDATE public.orders
  SET scan_locked_by = NULL,
      scan_locked_at = NULL
  WHERE id = p_order_id
    AND scan_locked_by = auth.uid()
    AND status IN ('paid', 'ready');

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.release_qr_scan_lock(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_qr_scan_lock(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.deliver_scanned_order(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_role           text;
  v_order          public.orders%ROWTYPE;
  v_updated        public.orders%ROWTYPE;
  v_locked_by_name text;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'unauthorized', 'message', 'Authentication required.');
  END IF;

  v_role := public.get_my_role();
  IF v_role NOT IN ('staff', 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'Staff or Admin role required.');
  END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'Order not found.');
  END IF;

  IF v_order.status = 'collected' OR v_order.qr_scanned_count >= 1 THEN
    INSERT INTO public.fraud_logs (order_id, reason, scanned_by, notes)
    VALUES (v_order.id, 'duplicate_scan', auth.uid(), 'Attempted delivery of already collected order');
    RETURN jsonb_build_object('ok', false, 'code', 'duplicate_scan', 'message', 'This order was already collected.');
  END IF;

  IF v_order.created_at < now() - interval '8 hours' THEN
    UPDATE public.orders
    SET status         = 'cancelled',
        scan_locked_by = NULL,
        scan_locked_at = NULL
    WHERE id = v_order.id;

    INSERT INTO public.fraud_logs (order_id, reason, scanned_by, notes)
    VALUES (v_order.id, 'expired_order', auth.uid(), 'Order expired before delivery confirmation');
    RETURN jsonb_build_object('ok', false, 'code', 'expired_order', 'message', 'Order has expired.');
  END IF;

  IF v_order.status NOT IN ('paid', 'ready') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_status', 'message', format('Order status "%s" cannot be delivered.', v_order.status));
  END IF;

  IF v_order.scan_locked_by IS NOT NULL
     AND v_order.scan_locked_by <> auth.uid()
     AND v_order.scan_locked_at > now() - interval '60 seconds' THEN
    SELECT name INTO v_locked_by_name FROM public.profiles WHERE id = v_order.scan_locked_by;
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'in_delivery',
      'message', format('Currently in delivery stage on %s''s scanner.', COALESCE(v_locked_by_name, 'another staff member'))
    );
  END IF;

  UPDATE public.orders
  SET status           = 'collected',
      qr_scanned_count = 1,
      scan_locked_by   = NULL,
      scan_locked_at   = NULL,
      collected_by     = auth.uid(),
      collected_at     = now()
  WHERE id = v_order.id
  RETURNING * INTO v_updated;

  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(v_updated));
END;
$$;

REVOKE ALL ON FUNCTION public.deliver_scanned_order(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deliver_scanned_order(uuid) TO authenticated, service_role;
