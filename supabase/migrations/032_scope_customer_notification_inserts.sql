-- Customer-created notifications must belong to the authenticated customer and
-- may reference only a business connected to that customer's own records.
BEGIN;

CREATE POLICY customer_self_notifications_insert
  ON public.notifications
  FOR INSERT TO hospitality_rls_enforced
  WITH CHECK (
    NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
    AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND recipient_user_id = NULLIF(current_setting('app.current_user_id', true), '')
    AND recipient_role = 'customer'
    AND (
      business_id IS NULL
      OR EXISTS (
        SELECT 1
        FROM public.orders o
        WHERE o.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
          AND o.business_id = notifications.business_id
      )
      OR EXISTS (
        SELECT 1
        FROM public.reservations r
        WHERE r.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
          AND r.business_id = notifications.business_id
      )
      OR EXISTS (
        SELECT 1
        FROM public.customer_folios cf
        WHERE cf.customer_id = NULLIF(current_setting('app.current_customer_id', true), '')
          AND cf.business_id = notifications.business_id
      )
    )
  );

COMMIT;
