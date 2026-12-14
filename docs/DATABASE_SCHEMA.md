# HOSPITALITY OS — Relational Database Schema

All core entities enforce referential integrity (`FOREIGN KEY`), tenant isolation (`business_id`), unique constraint protection against duplicate bookings/transactions, and ACID transaction safety.

## Entity Relationship Summary

### 1. Multi-Tenancy & Identity
- `businesses`: Tenant root (`id`, `slug`, `name`, `category`, `currency`, `tax_rate`, `service_charge_rate`, `default_closing_time`, `timezone`, `status`, `created_at`)
- `business_profiles`: Extended public details (`business_id`, `logo_url`, `cover_url`, `gallery_json`, `description`, `phone`, `email`, `website`, `operating_hours`, `services_json`, `rating_avg`, `review_count`)
- `branches`: Physical locations (`id`, `business_id`, `name`, `code`, `address`, `city`, `state`, `country`, `latitude`, `longitude`, `phone`, `timezone`, `closing_time`, `is_primary`, `is_active`)
- `users`: Global user identities (`id`, `email`, `phone`, `password_hash`, `full_name`, `portal_type` ['customer'|'staff'|'ceo'], `is_active`, `created_at`)
- `sessions`: Server-side auth tokens (`id`, `token_hash`, `user_id`, `business_id`, `branch_id`, `device_info`, `ip_address`, `expires_at`, `revoked_at`)
- `password_reset_tokens`: Password recovery (`id`, `user_id`, `token_hash`, `expires_at`, `used_at`)
- `customers`: Customer profiles (`id`, `user_id`, `full_name`, `email`, `phone`, `loyalty_points`, `created_at`)

### 2. Organization & Access Control
- `departments`: Operational units (`id`, `business_id`, `branch_id`, `name`, `type` ['reception'|'kitchen'|'bar'|'laundry'|'housekeeping'|'spa'|'pool'|'events'|'room_service'|'security'|'maintenance'|'custom'], `description`, `is_active`, `config_json`)
- `employees`: Tenant-scoped staff records (`id`, `user_id`, `business_id`, `branch_id`, `department_id`, `role` ['ceo'|'manager'|'branch_manager'|'supervisor'|'receptionist'|'kitchen'|'bar'|'waiter'|'cashier'|'housekeeping'|'storekeeper'|'inventory_officer'|'accountant'|'security'], `employee_code`, `permissions_json`, `status` ['active'|'suspended'], `hired_at`)
- `tables`: Dining/Lounge tables (`id`, `business_id`, `branch_id`, `table_number`, `zone`, `capacity`, `status`)

### 3. Hospitality Accommodation (Reception)
- `room_categories`: Room tiers (`id`, `business_id`, `branch_id`, `name`, `description`, `base_price`, `max_occupancy`, `amenities_json`, `image_url`)
- `rooms`: Physical rooms (`id`, `business_id`, `branch_id`, `category_id`, `room_number`, `floor`, `price_per_night`, `description`, `images_json`, `status` ['available'|'occupied'|'reserved'|'maintenance'])
- `reservations`: Bookings & stays (`id`, `booking_ref`, `business_id`, `branch_id`, `room_id`, `customer_id`, `guest_name`, `guest_phone`, `guest_email`, `check_in_date`, `check_out_date`, `actual_check_in_at`, `actual_check_out_at`, `nights`, `nightly_rate`, `subtotal`, `tax_amount`, `service_charge`, `total_amount`, `amount_paid`, `balance_due`, `status` ['pending'|'confirmed'|'checked_in'|'checked_out'|'cancelled'], `source` ['online'|'walk_in'|'offline_sync'], `created_by_user_id`, `notes`)

### 4. Inventory, Recipes & Supply Chain
- `suppliers`: Vendor directory (`id`, `business_id`, `name`, `contact_person`, `phone`, `email`, `address`)
- `product_categories`: Menu & stock groups (`id`, `business_id`, `department_id`, `name`)
- `products`: Menu items, bar drinks, ingredients, & services (`id`, `business_id`, `branch_id`, `department_id`, `category_id`, `name`, `sku`, `barcode`, `image_url`, `product_type` ['prepared_food'|'beverage'|'ingredient'|'retail'|'service'], `unit`, `purchase_price`, `selling_price`, `opening_qty`, `current_qty`, `min_stock_level`, `supplier_id`, `batch_number`, `expiry_date`, `date_received`, `is_recipe_item`, `is_fractional`, `bottle_volume_ml`, `serving_size_ml`, `open_bottle_remaining_ml`, `is_available`, `is_active`)
- `recipes`: Bill of materials per 1 serving (`id`, `business_id`, `product_id`, `ingredient_product_id`, `quantity_required`, `unit`)
- `purchase_orders` & `purchase_order_items`: Procurement & receiving notes
- `stock_movements`: Immutable stock ledger (`id`, `business_id`, `branch_id`, `department_id`, `product_id`, `shift_id`, `movement_type`, `quantity_delta`, `previous_qty`, `new_qty`, `unit_cost`, `reference_type`, `reference_id`, `reason`, `approved_by_user_id`, `performed_by_user_id`, `client_tx_id`, `created_at`)

### 5. Orders, POS Sales, Payments & Accounting
- `shifts`: Department shifts (`id`, `business_id`, `branch_id`, `department_id`, `business_date`, `opened_by_user_id`, `opened_at`, `scheduled_close_at`, `closed_by_user_id`, `closed_at`, `close_type` ['staff_closed'|'automatically_closed'], `status` ['open'|'closed'], `opening_cash`)
- `orders`: Master customer/POS order (`id`, `order_ref`, `business_id`, `branch_id`, `customer_id`, `order_type` ['dine_in'|'takeaway'|'delivery'|'room_service'|'service'], `table_id`, `room_id`, `table_or_room_label`, `special_instructions`, `subtotal`, `discount_amount`, `tax_amount`, `service_charge`, `total_amount`, `amount_paid`, `payment_status` ['unpaid'|'partial'|'paid'|'refunded'], `status` ['received'|'accepted'|'preparing'|'ready'|'served'|'completed'|'cancelled'], `client_tx_id`, `created_by_user_id`, `created_at`)
- `department_orders`: Auto-routed split queues (`id`, `order_id`, `business_id`, `branch_id`, `department_id`, `shift_id`, `status`, `subtotal`, `handled_by_user_id`, `updated_at`)
- `order_items`: Individual lines (`id`, `order_id`, `department_order_id`, `product_id`, `product_name`, `quantity`, `serving_unit`, `unit_price`, `unit_cost`, `line_total`, `line_cost`, `status`, `is_complimentary`)
- `payments`: Immutable payment ledger (`id`, `payment_ref`, `business_id`, `branch_id`, `department_id`, `shift_id`, `order_id`, `reservation_id`, `payment_method` ['cash'|'pos_card'|'bank_transfer'|'paystack'|'flutterwave'|'online'], `payment_type` ['payment'|'deposit'|'refund'|'reversal'], `amount`, `status` ['completed'|'pending'|'failed'], `provider_ref`, `recorded_by_user_id`, `client_tx_id`, `created_at`)
- `expenses`: Operating expenses (`id`, `business_id`, `branch_id`, `department_id`, `category`, `description`, `amount`, `payment_method`, `expense_date`, `recorded_by_user_id`, `approved_by_user_id`, `created_at`)
- `daily_closing_reports`: Permanent shift closing snapshots (`id`, `report_ref`, `business_id`, `branch_id`, `department_id`, `shift_id`, `business_date`, `close_type`, `closed_by_user_id`, `closed_by_name`, `closed_at`, `items_sold_count`, `gross_sales`, `discounts_total`, `net_sales`, `cash_total`, `card_total`, `transfer_total`, `digital_total`, `outstanding_total`, `refunds_total`, `returns_total`, `complimentary_total`, `damaged_total`, `wastage_total`, `declared_cash`, `cash_variance`, `stock_summary_json`, `financial_summary_json`, `is_locked`)

### 6. Governance, Loss Prevention, Notifications & Offline Sync
- `loss_prevention_alerts`: Exception detection (`id`, `business_id`, `branch_id`, `department_id`, `employee_user_id`, `alert_type`, `risk_level`, `transaction_ref`, `expected_value`, `actual_value`, `difference`, `explanation`, `investigation_status` ['open'|'investigating'|'resolved'|'dismissed'], `resolution_notes`, `reviewed_by_user_id`, `created_at`)
- `audit_logs`: Append-only immutable trail (`id`, `business_id`, `branch_id`, `department_id`, `actor_user_id`, `actor_name`, `action`, `entity_type`, `entity_id`, `previous_value_json`, `new_value_json`, `device_info`, `ip_address`, `created_at`)
- `notifications`: In-app notification feed (`id`, `business_id`, `recipient_user_id`, `recipient_role`, `category`, `title`, `message`, `link_url`, `is_read`, `created_at`)
- `customer_reviews`: Ratings & feedback (`id`, `business_id`, `customer_id`, `rating`, `comment`, `created_at`)
- `sync_receipts`: Idempotency log for offline transactions (`id`, `business_id`, `client_tx_id`, `entity_type`, `server_entity_id`, `status`, `created_at`)
