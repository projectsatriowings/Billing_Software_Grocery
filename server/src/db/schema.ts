/**
 * Database schema (PostgreSQL / Neon).
 * - Every business-owned table carries tenant_id; the API always filters by it.
 * - Money: BIGINT paise. Quantity: BIGINT milli-units. Tax rate: INTEGER basis points.
 * - Posted documents are never updated in place except for payment status; corrections are new linked documents.
 * Add new migrations as new entries; never edit an applied one.
 */
export interface Migration { version: number; statements: string[] }

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE tenants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        business_type TEXT NOT NULL DEFAULT 'general',
        gstin TEXT, state_code TEXT NOT NULL DEFAULT '33', address TEXT, phone TEXT, upi_id TEXT,
        invoice_prefix TEXT NOT NULL DEFAULT 'INV',
        plan TEXT NOT NULL DEFAULT 'free',
        timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
        language TEXT NOT NULL DEFAULT 'en',
        locations JSONB NOT NULL DEFAULT '["MAIN"]',
        loyalty_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        loyalty_points_per_100 INTEGER NOT NULL DEFAULT 10,
        loyalty_point_value_minor INTEGER NOT NULL DEFAULT 10,
        loyalty_min_points_redeem INTEGER NOT NULL DEFAULT 10,
        owner_email TEXT,
        logo_url TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE users (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        name TEXT NOT NULL, email TEXT NOT NULL, password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner','manager','cashier','accountant')),
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_login_at TIMESTAMPTZ
      )`,
      `CREATE UNIQUE INDEX users_email_uq ON users (lower(email))`,
      `CREATE INDEX users_tenant ON users (tenant_id)`,
      `CREATE TABLE parties (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        type TEXT NOT NULL CHECK (type IN ('customer','supplier')),
        name TEXT NOT NULL, phone TEXT, email TEXT, gstin TEXT, state_code TEXT, address TEXT,
        credit_limit_minor BIGINT NOT NULL DEFAULT 0,
        loyalty_points INTEGER NOT NULL DEFAULT 0,
        custom JSONB NOT NULL DEFAULT '{}',
        active BOOLEAN NOT NULL DEFAULT TRUE,
        deactivation_reason TEXT,
        import_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX parties_lookup ON parties (tenant_id, type, lower(name))`,
      `CREATE TABLE items (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        name TEXT NOT NULL, sku TEXT, barcode TEXT, hsn TEXT, unit TEXT NOT NULL DEFAULT 'pcs', category TEXT,
        price_minor BIGINT NOT NULL DEFAULT 0,
        cost_minor BIGINT NOT NULL DEFAULT 0,
        tax_rate_bp INTEGER NOT NULL DEFAULT 0,
        tax_inclusive BOOLEAN NOT NULL DEFAULT FALSE,
        track_stock BOOLEAN NOT NULL DEFAULT TRUE,
        track_batch BOOLEAN NOT NULL DEFAULT FALSE,
        reorder_milli BIGINT NOT NULL DEFAULT 0,
        favorite BOOLEAN NOT NULL DEFAULT FALSE,
        custom JSONB NOT NULL DEFAULT '{}',
        active BOOLEAN NOT NULL DEFAULT TRUE,
        deactivation_reason TEXT,
        import_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX items_barcode_uq ON items (tenant_id, barcode) WHERE barcode IS NOT NULL AND barcode <> ''`,
      `CREATE INDEX items_lookup ON items (tenant_id, lower(name))`,
      `CREATE INDEX items_sku ON items (tenant_id, sku)`,
      `CREATE TABLE stock_moves (
        id TEXT PRIMARY KEY,
        seq BIGSERIAL,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        item_id TEXT NOT NULL REFERENCES items(id),
        location TEXT NOT NULL DEFAULT 'MAIN',
        qty_milli BIGINT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('opening','purchase','sale','return','adjust','transfer')),
        ref_type TEXT, ref_id TEXT, ref_line_id TEXT,
        batch_no TEXT, expiry TEXT,
        unit_cost_minor BIGINT,
        reason TEXT, user_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX stock_moves_item ON stock_moves (tenant_id, item_id, location)`,
      `CREATE INDEX stock_moves_ref ON stock_moves (tenant_id, ref_id)`,
      `CREATE TABLE number_series (
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        series TEXT NOT NULL,
        next_no INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (tenant_id, series)
      )`,
      `CREATE TABLE shifts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
        opened_at TIMESTAMPTZ NOT NULL DEFAULT now(), closed_at TIMESTAMPTZ,
        opening_cash_minor BIGINT NOT NULL DEFAULT 0,
        expected_cash_minor BIGINT, counted_cash_minor BIGINT, variance_minor BIGINT,
        summary JSONB, note TEXT
      )`,
      `CREATE UNIQUE INDEX shifts_one_open ON shifts (tenant_id, user_id) WHERE status = 'open'`,
      `CREATE TABLE invoices (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        client_id TEXT NOT NULL,
        number TEXT NOT NULL,
        device_number TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('sale','credit_note')),
        status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','cancelled')),
        bdate TEXT NOT NULL,
        party_id TEXT REFERENCES parties(id),
        customer_name TEXT, customer_phone TEXT, customer_gstin TEXT,
        place_state TEXT, intra BOOLEAN NOT NULL DEFAULT TRUE,
        subtotal_minor BIGINT NOT NULL, discount_minor BIGINT NOT NULL DEFAULT 0,
        taxable_minor BIGINT NOT NULL, cgst_minor BIGINT NOT NULL DEFAULT 0, sgst_minor BIGINT NOT NULL DEFAULT 0, igst_minor BIGINT NOT NULL DEFAULT 0,
        round_off_minor BIGINT NOT NULL DEFAULT 0, total_minor BIGINT NOT NULL,
        paid_minor BIGINT NOT NULL DEFAULT 0, balance_minor BIGINT NOT NULL DEFAULT 0,
        applied_minor BIGINT NOT NULL DEFAULT 0,
        rule_version TEXT NOT NULL, calc JSONB NOT NULL DEFAULT '{}',
        custom JSONB NOT NULL DEFAULT '{}', note TEXT,
        linked_invoice_id TEXT REFERENCES invoices(id),
        reason TEXT,
        share_token TEXT NOT NULL,
        device_id TEXT, offline BOOLEAN NOT NULL DEFAULT FALSE,
        config_version INTEGER NOT NULL DEFAULT 0,
        flags JSONB NOT NULL DEFAULT '[]',
        created_by TEXT REFERENCES users(id),
        client_created_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX invoices_client_uq ON invoices (tenant_id, client_id)`,
      `CREATE UNIQUE INDEX invoices_number_uq ON invoices (tenant_id, number)`,
      `CREATE UNIQUE INDEX invoices_token_uq ON invoices (share_token)`,
      `CREATE INDEX invoices_date ON invoices (tenant_id, bdate)`,
      `CREATE INDEX invoices_party ON invoices (tenant_id, party_id)`,
      `CREATE INDEX invoices_link ON invoices (linked_invoice_id)`,
      `CREATE TABLE invoice_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        invoice_id TEXT NOT NULL REFERENCES invoices(id),
        pos INTEGER NOT NULL,
        item_id TEXT REFERENCES items(id),
        name TEXT NOT NULL, hsn TEXT, unit TEXT,
        qty_milli BIGINT NOT NULL, price_minor BIGINT NOT NULL, discount_minor BIGINT NOT NULL DEFAULT 0,
        tax_rate_bp INTEGER NOT NULL, inclusive BOOLEAN NOT NULL,
        taxable_minor BIGINT NOT NULL, cgst_minor BIGINT NOT NULL DEFAULT 0, sgst_minor BIGINT NOT NULL DEFAULT 0, igst_minor BIGINT NOT NULL DEFAULT 0,
        total_minor BIGINT NOT NULL,
        batch_no TEXT, serial_no TEXT,
        orig_line_id TEXT
      )`,
      `CREATE INDEX invoice_lines_inv ON invoice_lines (invoice_id)`,
      `CREATE INDEX invoice_lines_item ON invoice_lines (tenant_id, item_id)`,
      `CREATE INDEX invoice_lines_orig ON invoice_lines (orig_line_id)`,
      `CREATE TABLE purchases (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        supplier_id TEXT NOT NULL REFERENCES parties(id),
        bill_no TEXT, bdate TEXT NOT NULL,
        taxable_minor BIGINT NOT NULL, tax_minor BIGINT NOT NULL, total_minor BIGINT NOT NULL,
        paid_minor BIGINT NOT NULL DEFAULT 0, balance_minor BIGINT NOT NULL DEFAULT 0,
        note TEXT, created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX purchases_date ON purchases (tenant_id, bdate)`,
      `CREATE TABLE purchase_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        purchase_id TEXT NOT NULL REFERENCES purchases(id),
        item_id TEXT NOT NULL REFERENCES items(id),
        name TEXT NOT NULL, qty_milli BIGINT NOT NULL, cost_minor BIGINT NOT NULL, tax_rate_bp INTEGER NOT NULL DEFAULT 0,
        taxable_minor BIGINT NOT NULL, tax_minor BIGINT NOT NULL, total_minor BIGINT NOT NULL,
        batch_no TEXT, expiry TEXT
      )`,
      `CREATE TABLE payments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        kind TEXT NOT NULL CHECK (kind IN ('receipt','refund','supplier_payment')),
        method TEXT NOT NULL CHECK (method IN ('cash','upi','card','bank')),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        invoice_id TEXT REFERENCES invoices(id),
        purchase_id TEXT REFERENCES purchases(id),
        party_id TEXT REFERENCES parties(id),
        reference TEXT,
        shift_id TEXT REFERENCES shifts(id),
        bdate TEXT NOT NULL,
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX payments_date ON payments (tenant_id, bdate)`,
      `CREATE INDEX payments_invoice ON payments (invoice_id)`,
      `CREATE INDEX payments_shift ON payments (shift_id)`,
      `CREATE TABLE audit_log (
        id TEXT PRIMARY KEY,
        seq BIGSERIAL,
        tenant_id TEXT NOT NULL,
        user_id TEXT, user_name TEXT,
        action TEXT NOT NULL, entity TEXT, entity_id TEXT,
        detail JSONB NOT NULL DEFAULT '{}',
        reason TEXT, correlation_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX audit_tenant ON audit_log (tenant_id, seq DESC)`,
      `CREATE TABLE config_versions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        version INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft','published','archived')),
        payload JSONB NOT NULL,
        note TEXT, created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_at TIMESTAMPTZ
      )`,
      `CREATE UNIQUE INDEX config_ver_uq ON config_versions (tenant_id, version)`,
      `CREATE UNIQUE INDEX config_one_draft ON config_versions (tenant_id) WHERE status = 'draft'`,
      `CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        invoice_id TEXT REFERENCES invoices(id),
        channel TEXT NOT NULL, to_phone TEXT,
        status TEXT NOT NULL, provider_id TEXT, error TEXT,
        created_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE imports (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        kind TEXT NOT NULL, filename TEXT,
        total_rows INTEGER NOT NULL, accepted INTEGER NOT NULL, rejected INTEGER NOT NULL,
        errors JSONB NOT NULL DEFAULT '[]', mapping JSONB NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'committed',
        created_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE support_tickets (
        id TEXT PRIMARY KEY,
        ref TEXT NOT NULL,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        subject TEXT NOT NULL, body TEXT,
        diagnostics JSONB NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'open',
        created_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
    ],
  },
  {
    version: 2,
    statements: [
      `CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        name TEXT NOT NULL,
        description TEXT,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS categories_name_uq ON categories (tenant_id, lower(name))`,
      `CREATE INDEX IF NOT EXISTS categories_tenant ON categories (tenant_id)`,
    ],
  },
  {
    version: 3,
    statements: [
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'posted'`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS subtotal_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS discount_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS cgst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS sgst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS igst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS round_off_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS payment_method TEXT`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS hsn TEXT`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS unit TEXT`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS discount_minor BIGINT NOT NULL DEFAULT 0`,
      `CREATE INDEX IF NOT EXISTS purchases_tenant_status ON purchases (tenant_id, status)`,
    ],
  },
  {
    version: 4,
    statements: [
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS whatsapp_send_count INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS whatsapp_last_sent_at TIMESTAMPTZ`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS whatsapp_last_sent_to TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS whatsapp_last_language TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS whatsapp_last_sent_by TEXT REFERENCES users(id)`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS whatsapp_enabled BOOLEAN NOT NULL DEFAULT TRUE`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS whatsapp_default_lang TEXT NOT NULL DEFAULT 'en'`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS whatsapp_include_link BOOLEAN NOT NULL DEFAULT FALSE`,
    ],
  },
  {
    version: 5,
    statements: [
      `ALTER TABLE parties ADD COLUMN IF NOT EXISTS advance_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS receipt_number TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS customer_id TEXT REFERENCES parties(id)`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS note TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS advance_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'posted'`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS reversed_by TEXT REFERENCES users(id)`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS reversal_reason TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS share_token TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS whatsapp_send_count INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS whatsapp_last_sent_at TIMESTAMPTZ`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS whatsapp_last_sent_to TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS whatsapp_last_language TEXT`,
      `ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_check`,
      `ALTER TABLE payments ADD CONSTRAINT payments_method_check CHECK (method IN ('cash','upi','card','bank','cheque'))`,
      `CREATE TABLE IF NOT EXISTS payment_allocations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        payment_id TEXT NOT NULL REFERENCES payments(id),
        invoice_id TEXT NOT NULL REFERENCES invoices(id),
        customer_id TEXT NOT NULL REFERENCES parties(id),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (payment_id, invoice_id)
      )`,
      `CREATE INDEX IF NOT EXISTS payment_allocations_payment ON payment_allocations (payment_id)`,
      `CREATE INDEX IF NOT EXISTS payment_allocations_invoice ON payment_allocations (invoice_id)`,
      `CREATE INDEX IF NOT EXISTS payment_allocations_customer ON payment_allocations (tenant_id, customer_id)`,
      `CREATE INDEX IF NOT EXISTS payments_receipt_no ON payments (tenant_id, receipt_number)`,
      `CREATE INDEX IF NOT EXISTS payments_customer ON payments (tenant_id, customer_id)`,
      `CREATE INDEX IF NOT EXISTS payments_status ON payments (tenant_id, status)`,
    ],
  },
  {
    version: 6,
    statements: [
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS mode TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_date TIMESTAMPTZ`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS received_by TEXT REFERENCES users(id)`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS reference_no TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS client_id TEXT`,
      `ALTER TABLE payments ALTER COLUMN kind DROP NOT NULL`,
      `ALTER TABLE payments ALTER COLUMN bdate DROP NOT NULL`,
    ],
  },
  {
    version: 7,
    statements: [
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_amount_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_mode TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_reference TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS advance_amount_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS void_reason TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS voided_by TEXT REFERENCES users(id)`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
      `ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_status_check`,
      `ALTER TABLE invoices ADD CONSTRAINT invoices_status_check CHECK (status IN ('posted','cancelled','voided'))`,
      `ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS reason TEXT`,
      `ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS restock BOOLEAN NOT NULL DEFAULT TRUE`,
      `CREATE TABLE IF NOT EXISTS credit_allocations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        credit_note_id TEXT NOT NULL REFERENCES invoices(id),
        invoice_id TEXT NOT NULL REFERENCES invoices(id),
        customer_id TEXT REFERENCES parties(id),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (credit_note_id, invoice_id)
      )`,
      `CREATE INDEX IF NOT EXISTS credit_allocations_cn ON credit_allocations (credit_note_id)`,
      `CREATE INDEX IF NOT EXISTS credit_allocations_invoice ON credit_allocations (invoice_id)`,
      `CREATE INDEX IF NOT EXISTS credit_allocations_customer ON credit_allocations (tenant_id, customer_id)`,
      `CREATE INDEX IF NOT EXISTS invoices_idemp ON invoices (tenant_id, idempotency_key)`,
    ],
  },
  {
    version: 8,
    statements: [
      `ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_check`,
      `ALTER TABLE payments ADD CONSTRAINT payments_method_check CHECK (method IN ('cash','upi','card','bank','cheque','advance'))`,
    ],
  },
  {
    version: 9,
    statements: [
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS purchase_number TEXT`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS supplier_invoice_number TEXT`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS supplier_invoice_date TEXT`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS purchase_date TEXT`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS itc_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS other_charges_label TEXT`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS other_charges_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS other_charges_gst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS other_charges_gst_bp INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS void_reason TEXT`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS voided_by TEXT REFERENCES users(id)`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS billed_qty_milli BIGINT`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS received_qty_milli BIGINT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_number TEXT`,
      `CREATE TABLE IF NOT EXISTS supplier_payment_allocations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        payment_id TEXT NOT NULL REFERENCES payments(id),
        purchase_id TEXT NOT NULL REFERENCES purchases(id),
        supplier_id TEXT NOT NULL REFERENCES parties(id),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        status TEXT NOT NULL DEFAULT 'posted',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (payment_id, purchase_id)
      )`,
      `CREATE INDEX IF NOT EXISTS supplier_payment_alloc_pay ON supplier_payment_allocations (payment_id)`,
      `CREATE INDEX IF NOT EXISTS supplier_payment_alloc_pur ON supplier_payment_allocations (purchase_id)`,
      `CREATE INDEX IF NOT EXISTS supplier_payment_alloc_sup ON supplier_payment_allocations (tenant_id, supplier_id)`,
      `CREATE INDEX IF NOT EXISTS purchases_number ON purchases (tenant_id, purchase_number)`,
      `CREATE INDEX IF NOT EXISTS purchases_sup_inv ON purchases (tenant_id, supplier_id, supplier_invoice_number)`,
      `CREATE INDEX IF NOT EXISTS purchases_idemp ON purchases (tenant_id, idempotency_key)`,
      `CREATE INDEX IF NOT EXISTS payments_payment_no ON payments (tenant_id, payment_number)`,
    ],
  },
  {
    version: 10,
    statements: [
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS cgst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS sgst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS igst_minor BIGINT NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: 11,
    statements: [
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS cgst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS sgst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS igst_minor BIGINT NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: 12,
    statements: [
      `ALTER TABLE items ADD COLUMN IF NOT EXISTS min_stock_milli BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE items ADD COLUMN IF NOT EXISTS preferred_supplier_id TEXT REFERENCES parties(id)`,
      `ALTER TABLE stock_moves ADD COLUMN IF NOT EXISTS notes TEXT`,
      `CREATE TABLE IF NOT EXISTS stock_adjustments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        adjustment_number TEXT NOT NULL,
        item_id TEXT NOT NULL REFERENCES items(id),
        location TEXT NOT NULL DEFAULT 'MAIN',
        adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('quantity', 'physical_count')),
        reason TEXT NOT NULL CHECK (reason IN ('damaged', 'expired', 'missing', 'found', 'correction', 'physical_count_diff', 'other')),
        old_qty_milli BIGINT NOT NULL,
        new_qty_milli BIGINT NOT NULL,
        change_qty_milli BIGINT NOT NULL,
        unit_cost_minor BIGINT NOT NULL DEFAULT 0,
        notes TEXT,
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS stock_adjustments_tenant ON stock_adjustments (tenant_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS stock_adjustments_item ON stock_adjustments (tenant_id, item_id)`,
      `CREATE TABLE IF NOT EXISTS stock_counts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        count_number TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('draft', 'in_progress', 'completed', 'cancelled')),
        category TEXT,
        location TEXT NOT NULL DEFAULT 'MAIN',
        notes TEXT,
        created_by TEXT REFERENCES users(id),
        finalized_by TEXT REFERENCES users(id),
        finalized_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS stock_counts_tenant ON stock_counts (tenant_id, status)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS stock_counts_number_uq ON stock_counts (tenant_id, count_number)`,
      `CREATE TABLE IF NOT EXISTS stock_count_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        count_id TEXT NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL REFERENCES items(id),
        system_qty_milli BIGINT NOT NULL DEFAULT 0,
        counted_qty_milli BIGINT,
        diff_qty_milli BIGINT,
        unit_cost_minor BIGINT NOT NULL DEFAULT 0,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS stock_count_lines_count ON stock_count_lines (count_id)`,
      `CREATE INDEX IF NOT EXISTS stock_count_lines_item ON stock_count_lines (tenant_id, item_id)`,
      `CREATE INDEX IF NOT EXISTS stock_moves_tenant_created ON stock_moves (tenant_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS stock_moves_kind ON stock_moves (tenant_id, kind)`,
    ],
  },
  {
    version: 13,
    statements: [
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS shift_number TEXT`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS location TEXT NOT NULL DEFAULT 'MAIN'`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS closed_by TEXT REFERENCES users(id)`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS reviewed_by TEXT REFERENCES users(id)`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS review_notes TEXT`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
      `CREATE INDEX IF NOT EXISTS shifts_tenant_status ON shifts (tenant_id, status)`,
      `CREATE INDEX IF NOT EXISTS shifts_tenant_user ON shifts (tenant_id, user_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS shifts_number_uq ON shifts (tenant_id, shift_number) WHERE shift_number IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS cash_movements (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        shift_id TEXT NOT NULL REFERENCES shifts(id),
        movement_type TEXT NOT NULL CHECK (movement_type IN ('cash_in', 'cash_out')),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        reason TEXT NOT NULL,
        notes TEXT,
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS cash_movements_shift ON cash_movements (tenant_id, shift_id)`,
      `CREATE INDEX IF NOT EXISTS cash_movements_tenant_created ON cash_movements (tenant_id, created_at DESC)`,
    ],
  },
  {
    version: 14,
    statements: [
      `CREATE TABLE IF NOT EXISTS product_barcodes (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        product_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        barcode TEXT NOT NULL,
        barcode_type TEXT NOT NULL DEFAULT 'INTERNAL' CHECK (barcode_type IN ('INTERNAL', 'MANUFACTURER')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS product_barcodes_uq ON product_barcodes (tenant_id, barcode)`,
      `CREATE INDEX IF NOT EXISTS product_barcodes_product ON product_barcodes (tenant_id, product_id)`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS assigned_location TEXT NOT NULL DEFAULT 'MAIN'`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS assigned_counter TEXT NOT NULL DEFAULT 'COUNTER-1'`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_locations JSONB NOT NULL DEFAULT '["MAIN"]'`,
      `CREATE TABLE IF NOT EXISTS branches (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        address TEXT,
        phone TEXT,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        counters JSONB NOT NULL DEFAULT '["COUNTER-1"]',
        manager_id TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, code)
      )`,
      `CREATE INDEX IF NOT EXISTS branches_tenant_code ON branches (tenant_id, code)`,
      `CREATE INDEX IF NOT EXISTS branches_tenant_active ON branches (tenant_id, active)`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS location TEXT NOT NULL DEFAULT 'MAIN'`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS counter TEXT DEFAULT 'COUNTER-1'`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS location TEXT NOT NULL DEFAULT 'MAIN'`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS counter TEXT DEFAULT 'COUNTER-1'`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS counter TEXT DEFAULT 'COUNTER-1'`,
      `CREATE INDEX IF NOT EXISTS invoices_tenant_location ON invoices (tenant_id, location)`,
      `CREATE INDEX IF NOT EXISTS payments_tenant_location ON payments (tenant_id, location)`,
      `CREATE INDEX IF NOT EXISTS shifts_tenant_location ON shifts (tenant_id, location)`,
      `ALTER TABLE parties ADD COLUMN IF NOT EXISTS loyalty_points INTEGER NOT NULL DEFAULT 0`,
      `CREATE INDEX IF NOT EXISTS parties_loyalty_pts ON parties (tenant_id, loyalty_points DESC)`,
    ],
  },
  {
    version: 15,
    statements: [
      `ALTER TABLE categories ADD COLUMN IF NOT EXISTS parent_id TEXT REFERENCES categories(id) ON DELETE SET NULL`,
      `CREATE INDEX IF NOT EXISTS categories_parent ON categories (tenant_id, parent_id)`,
    ],
  },
  {
    version: 16,
    statements: [
      `CREATE TABLE IF NOT EXISTS expenses (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        expense_number TEXT NOT NULL,
        expense_date TEXT NOT NULL,
        category TEXT NOT NULL,
        description TEXT,
        notes TEXT,
        supplier_id TEXT REFERENCES parties(id),
        supplier_name TEXT,
        supplier_gstin TEXT,
        supplier_invoice_number TEXT,
        supplier_invoice_date TEXT,
        tax_inclusive BOOLEAN NOT NULL DEFAULT FALSE,
        tax_rate_bp INTEGER NOT NULL DEFAULT 0,
        taxable_minor BIGINT NOT NULL DEFAULT 0,
        cgst_minor BIGINT NOT NULL DEFAULT 0,
        sgst_minor BIGINT NOT NULL DEFAULT 0,
        igst_minor BIGINT NOT NULL DEFAULT 0,
        total_minor BIGINT NOT NULL,
        payment_method TEXT NOT NULL DEFAULT 'cash',
        payment_status TEXT NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('paid','unpaid','partial')),
        paid_minor BIGINT NOT NULL DEFAULT 0,
        balance_minor BIGINT NOT NULL DEFAULT 0,
        gst_treatment TEXT NOT NULL DEFAULT 'exempt' CHECK (gst_treatment IN ('regular','composition','exempt','nil_rated','non_gst','import')),
        itc_eligibility TEXT NOT NULL DEFAULT 'ineligible' CHECK (itc_eligibility IN ('eligible','ineligible','blocked_17_5','pending_review')),
        itc_minor BIGINT NOT NULL DEFAULT 0,
        location TEXT NOT NULL DEFAULT 'MAIN',
        status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','voided')),
        void_reason TEXT,
        voided_by TEXT REFERENCES users(id),
        voided_at TIMESTAMPTZ,
        idempotency_key TEXT,
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS expenses_tenant_num_uq ON expenses (tenant_id, expense_number)`,
      `CREATE INDEX IF NOT EXISTS expenses_tenant_date ON expenses (tenant_id, expense_date DESC)`,
      `CREATE INDEX IF NOT EXISTS expenses_tenant_category ON expenses (tenant_id, category)`,
      `CREATE INDEX IF NOT EXISTS expenses_tenant_supplier ON expenses (tenant_id, supplier_id)`,
      `CREATE INDEX IF NOT EXISTS expenses_tenant_sup_inv ON expenses (tenant_id, supplier_gstin, supplier_invoice_number) WHERE supplier_invoice_number IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS expenses_tenant_idemp ON expenses (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS gstr2b_imports (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        gstin TEXT NOT NULL,
        return_period TEXT NOT NULL,
        filename TEXT NOT NULL,
        file_format TEXT NOT NULL CHECK (file_format IN ('json','csv')),
        total_records INTEGER NOT NULL DEFAULT 0,
        total_taxable_minor BIGINT NOT NULL DEFAULT 0,
        total_cgst_minor BIGINT NOT NULL DEFAULT 0,
        total_sgst_minor BIGINT NOT NULL DEFAULT 0,
        total_igst_minor BIGINT NOT NULL DEFAULT 0,
        matched_count INTEGER NOT NULL DEFAULT 0,
        mismatched_count INTEGER NOT NULL DEFAULT 0,
        missing_in_books_count INTEGER NOT NULL DEFAULT 0,
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS gstr2b_imports_tenant_period ON gstr2b_imports (tenant_id, return_period DESC)`,
      `CREATE TABLE IF NOT EXISTS gstr2b_records (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        import_id TEXT NOT NULL REFERENCES gstr2b_imports(id) ON DELETE CASCADE,
        return_period TEXT NOT NULL,
        supplier_gstin TEXT NOT NULL,
        supplier_name TEXT,
        invoice_number TEXT NOT NULL,
        invoice_type TEXT NOT NULL DEFAULT 'regular',
        invoice_date TEXT NOT NULL,
        taxable_minor BIGINT NOT NULL DEFAULT 0,
        cgst_minor BIGINT NOT NULL DEFAULT 0,
        sgst_minor BIGINT NOT NULL DEFAULT 0,
        igst_minor BIGINT NOT NULL DEFAULT 0,
        cess_minor BIGINT NOT NULL DEFAULT 0,
        total_gst_minor BIGINT NOT NULL DEFAULT 0,
        itc_availability TEXT NOT NULL DEFAULT 'Y',
        reason TEXT,
        matched_status TEXT NOT NULL DEFAULT 'unmatched',
        linked_doc_type TEXT,
        linked_doc_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS gstr2b_records_import ON gstr2b_records (import_id)`,
      `CREATE INDEX IF NOT EXISTS gstr2b_records_lookup ON gstr2b_records (tenant_id, return_period, supplier_gstin, invoice_number)`,
      `CREATE TABLE IF NOT EXISTS itc_reviews (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        doc_type TEXT NOT NULL CHECK (doc_type IN ('purchase','expense')),
        doc_id TEXT NOT NULL,
        return_period TEXT NOT NULL,
        original_taxable_minor BIGINT NOT NULL DEFAULT 0,
        original_cgst_minor BIGINT NOT NULL DEFAULT 0,
        original_sgst_minor BIGINT NOT NULL DEFAULT 0,
        original_igst_minor BIGINT NOT NULL DEFAULT 0,
        original_gst_minor BIGINT NOT NULL DEFAULT 0,
        gstr2b_record_id TEXT REFERENCES gstr2b_records(id) ON DELETE SET NULL,
        matching_status TEXT NOT NULL DEFAULT 'pending_review',
        eligibility_status TEXT NOT NULL DEFAULT 'pending_review',
        reviewed_eligible_cgst_minor BIGINT NOT NULL DEFAULT 0,
        reviewed_eligible_sgst_minor BIGINT NOT NULL DEFAULT 0,
        reviewed_eligible_igst_minor BIGINT NOT NULL DEFAULT 0,
        reviewed_eligible_itc_minor BIGINT NOT NULL DEFAULT 0,
        ineligible_itc_minor BIGINT NOT NULL DEFAULT 0,
        mismatch_minor BIGINT NOT NULL DEFAULT 0,
        review_decision_reason TEXT,
        reviewed_by TEXT REFERENCES users(id),
        reviewed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, doc_type, doc_id)
      )`,
      `CREATE INDEX IF NOT EXISTS itc_reviews_tenant_period ON itc_reviews (tenant_id, return_period)`,
      `CREATE INDEX IF NOT EXISTS itc_reviews_doc ON itc_reviews (tenant_id, doc_type, doc_id)`,
      `CREATE TABLE IF NOT EXISTS gst_filing_history (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        return_type TEXT NOT NULL,
        return_period TEXT NOT NULL,
        gstin TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        summary JSONB NOT NULL DEFAULT '{}',
        notes TEXT,
        filed_by TEXT REFERENCES users(id),
        filed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS gst_filing_history_lookup ON gst_filing_history (tenant_id, return_period DESC, return_type)`,
    ],
  },
  {
    version: 17,
    statements: [
      `CREATE INDEX IF NOT EXISTS invoices_sales_analysis ON invoices (tenant_id, status, kind, bdate)`,
      `CREATE INDEX IF NOT EXISTS invoices_user_date ON invoices (tenant_id, created_by, bdate)`,
      `CREATE INDEX IF NOT EXISTS invoice_lines_analysis ON invoice_lines (tenant_id, invoice_id, item_id)`,
    ],
  },
  {
    version: 18,
    statements: [
      `CREATE INDEX IF NOT EXISTS invoices_today_covering ON invoices (tenant_id, bdate, status, kind, created_at)`,
    ],
  },

  {
    version: 19,
    statements: [
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS loyalty_enabled BOOLEAN NOT NULL DEFAULT TRUE`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS loyalty_points_per_100 INTEGER NOT NULL DEFAULT 10`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS loyalty_point_value_minor INTEGER NOT NULL DEFAULT 10`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS loyalty_min_points_redeem INTEGER NOT NULL DEFAULT 10`,
    ],
  },
  {
    version: 20,
    statements: [
      `CREATE TABLE IF NOT EXISTS shop_payment_settings (
        tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
        upi_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        qr_type TEXT NOT NULL DEFAULT 'static' CHECK (qr_type IN ('static', 'dynamic')),
        provider TEXT NOT NULL DEFAULT 'manual' CHECK (provider IN ('manual', 'razorpay')),
        static_upi_id TEXT,
        static_merchant_name TEXT,
        rzp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
        rzp_mode TEXT NOT NULL DEFAULT 'test' CHECK (rzp_mode IN ('test', 'live')),
        rzp_key_id TEXT,
        rzp_key_secret_encrypted TEXT,
        rzp_webhook_secret_encrypted TEXT,
        rzp_qr_expiry_minutes INTEGER NOT NULL DEFAULT 10,
        status TEXT NOT NULL DEFAULT 'not_configured' CHECK (status IN ('not_configured', 'connected', 'error')),
        status_message TEXT,
        enabled_methods JSONB NOT NULL DEFAULT '["cash", "upi", "card", "credit"]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS payment_attempts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        invoice_id TEXT REFERENCES invoices(id),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        currency TEXT NOT NULL DEFAULT 'INR',
        qr_type TEXT NOT NULL DEFAULT 'dynamic' CHECK (qr_type IN ('static', 'dynamic')),
        provider TEXT NOT NULL DEFAULT 'razorpay' CHECK (provider IN ('manual', 'razorpay')),
        provider_qr_id TEXT,
        provider_payment_id TEXT,
        qr_payload TEXT,
        qr_image_url TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed', 'expired', 'cancelled')),
        error_reason TEXT,
        verified_at TIMESTAMPTZ,
        verified_by TEXT REFERENCES users(id),
        expires_at TIMESTAMPTZ,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        idempotency_key TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS payment_attempts_tenant ON payment_attempts (tenant_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS payment_attempts_invoice ON payment_attempts (tenant_id, invoice_id)`,
      `CREATE INDEX IF NOT EXISTS payment_attempts_provider_qr ON payment_attempts (provider_qr_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS payment_attempts_idemp ON payment_attempts (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS payment_webhook_events (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, event_id)
      )`,
      `CREATE INDEX IF NOT EXISTS payment_webhooks_tenant ON payment_webhook_events (tenant_id, processed_at DESC)`,
    ],
  },
  {
    version: 21,
    statements: [
      `ALTER TABLE shop_payment_settings DROP CONSTRAINT IF EXISTS shop_payment_settings_provider_check`,
      `ALTER TABLE shop_payment_settings ADD CONSTRAINT shop_payment_settings_provider_check CHECK (provider IN ('manual', 'razorpay', 'paytm', 'phonepe'))`,
      `ALTER TABLE payment_attempts DROP CONSTRAINT IF EXISTS payment_attempts_provider_check`,
      `ALTER TABLE payment_attempts ADD CONSTRAINT payment_attempts_provider_check CHECK (provider IN ('manual', 'razorpay', 'paytm', 'phonepe'))`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS paytm_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS paytm_mode TEXT NOT NULL DEFAULT 'test'`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS paytm_mid TEXT`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS paytm_merchant_key_encrypted TEXT`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS paytm_website TEXT NOT NULL DEFAULT 'DEFAULT'`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS phonepe_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS phonepe_mode TEXT NOT NULL DEFAULT 'test'`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS phonepe_mid TEXT`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS phonepe_salt_key_encrypted TEXT`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS phonepe_salt_index TEXT NOT NULL DEFAULT '1'`,
    ],
  },
  {
    version: 22,
    statements: [
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS bank_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS bank_account_name TEXT`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS bank_account_no TEXT`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS bank_ifsc TEXT`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS bank_name TEXT`,
      `ALTER TABLE shop_payment_settings ADD COLUMN IF NOT EXISTS bank_branch TEXT`,
    ],
  },
  {
    version: 23,
    statements: [
      `ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS reason TEXT`,
      `ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS correlation_id TEXT`,
      `ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS seq BIGSERIAL`,
    ],
  },
  {
    version: 29,
    statements: [
      `CREATE TABLE IF NOT EXISTS card_terminals (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT NOT NULL REFERENCES branches(id),
        counter TEXT,
        name TEXT NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('paytm', 'pinelabs', 'hdfc', 'icici', 'verifone', 'standalone', 'mock')),
        model TEXT,
        serial_number TEXT,
        terminal_id TEXT,
        merchant_id TEXT,
        connection_mode TEXT NOT NULL CHECK (connection_mode IN ('integrated', 'standalone')),
        ip_address TEXT,
        port INTEGER,
        api_endpoint TEXT,
        auth_token_encrypted TEXT,
        secret_key_encrypted TEXT,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline', 'busy', 'error')),
        last_seen_at TIMESTAMPTZ,
        config JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS card_terminals_tenant_branch ON card_terminals (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS card_terminals_counter ON card_terminals (tenant_id, branch_id, counter)`,
      `CREATE TABLE IF NOT EXISTS terminal_transactions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT NOT NULL REFERENCES branches(id),
        terminal_id TEXT NOT NULL REFERENCES card_terminals(id),
        invoice_id TEXT,
        counter TEXT,
        amount_minor BIGINT NOT NULL,
        currency TEXT NOT NULL DEFAULT 'INR',
        provider TEXT NOT NULL,
        connection_mode TEXT NOT NULL CHECK (connection_mode IN ('integrated', 'standalone')),
        provider_tx_id TEXT,
        provider_ref_no TEXT,
        card_network TEXT,
        card_last4 TEXT,
        auth_code TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'success', 'failed', 'cancelled', 'timeout', 'refunded')),
        error_reason TEXT,
        idempotency_key TEXT,
        cashier_id TEXT NOT NULL,
        cashier_name TEXT,
        verified_at TIMESTAMPTZ,
        verified_by TEXT CHECK (verified_by IN ('api', 'cashier_manual', 'webhook')),
        reconciled BOOLEAN NOT NULL DEFAULT FALSE,
        reconciled_at TIMESTAMPTZ,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS terminal_tx_tenant_branch ON terminal_transactions (tenant_id, branch_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS terminal_tx_terminal ON terminal_transactions (tenant_id, terminal_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS terminal_tx_invoice ON terminal_transactions (tenant_id, invoice_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS terminal_tx_idemp ON terminal_transactions (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS terminal_tx_rrn ON terminal_transactions (tenant_id, provider_ref_no) WHERE provider_ref_no IS NOT NULL`,
    ],
  },
  {
    version: 30,
    statements: [
      `ALTER TABLE items ADD COLUMN IF NOT EXISTS image_url TEXT`,
      `CREATE INDEX IF NOT EXISTS items_image ON items (tenant_id) WHERE image_url IS NOT NULL`,
    ],
  },
  {
    version: 31,
    statements: [
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS client_id TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS customer_name TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS customer_phone TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS customer_gstin TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS place_state TEXT DEFAULT '33'`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS intra BOOLEAN DEFAULT TRUE`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS round_off_minor BIGINT DEFAULT 0`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS rule_version TEXT DEFAULT '1.0'`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS calc JSONB DEFAULT '{}'`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS custom JSONB DEFAULT '{}'`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS linked_invoice_id TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS device_id TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS offline BOOLEAN DEFAULT FALSE`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS config_version INTEGER DEFAULT 0`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS flags JSONB DEFAULT '[]'`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS client_created_at TIMESTAMPTZ`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS party_name TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS party_phone TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS rounding_minor BIGINT DEFAULT 0`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_status TEXT DEFAULT 'paid'`,
      `CREATE INDEX IF NOT EXISTS invoices_client_id ON invoices (tenant_id, client_id)`,
    ],
  },
  {
    version: 32,
    statements: [
      `DELETE FROM categories 
       WHERE id NOT IN (
         SELECT DISTINCT ON (tenant_id, lower(name)) id 
         FROM categories 
         ORDER BY tenant_id, lower(name), created_at ASC, id ASC
       )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS categories_name_uq ON categories (tenant_id, lower(name))`,
    ],
  },
  {
    version: 33,
    statements: [
      `ALTER TABLE card_terminals ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
      `CREATE INDEX IF NOT EXISTS card_terminals_deleted_at ON card_terminals (tenant_id, deleted_at)`,
      `ALTER TABLE terminal_transactions ALTER COLUMN terminal_id DROP NOT NULL`,
      `ALTER TABLE terminal_transactions DROP CONSTRAINT IF EXISTS terminal_transactions_terminal_id_fkey`,
      `ALTER TABLE terminal_transactions ADD CONSTRAINT terminal_transactions_terminal_id_fkey FOREIGN KEY (terminal_id) REFERENCES card_terminals(id) ON DELETE SET NULL`,
    ],
  },
  {
    version: 34,
    statements: [
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS opening_cash_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS expected_cash_minor BIGINT`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS counted_cash_minor BIGINT`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS variance_minor BIGINT`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS note TEXT`,
    ],
  },
  {
    version: 35,
    statements: [
      `CREATE TABLE IF NOT EXISTS promotions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        name TEXT NOT NULL,
        description TEXT,
        type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','active','paused','expired')),
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        branches JSONB NOT NULL DEFAULT '["ALL"]'::jsonb,
        counters JSONB NOT NULL DEFAULT '["ALL"]'::jsonb,
        rules JSONB NOT NULL DEFAULT '{}'::jsonb,
        customer_eligibility_type TEXT NOT NULL DEFAULT 'all' CHECK (customer_eligibility_type IN ('all','selected')),
        eligible_customer_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        max_total_usage INTEGER DEFAULT NULL,
        max_usage_per_customer INTEGER DEFAULT NULL,
        current_usage_count INTEGER NOT NULL DEFAULT 0,
        show_banner_on_pos BOOLEAN NOT NULL DEFAULT TRUE,
        allow_stacking BOOLEAN NOT NULL DEFAULT FALSE,
        min_bill_amount_minor BIGINT NOT NULL DEFAULT 0,
        max_discount_minor BIGINT DEFAULT NULL,
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS promotions_tenant_status ON promotions (tenant_id, status)`,
      `CREATE INDEX IF NOT EXISTS promotions_dates ON promotions (tenant_id, start_date, end_date)`,
      `CREATE TABLE IF NOT EXISTS promotion_usage (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        promotion_id TEXT NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        party_id TEXT REFERENCES parties(id),
        customer_phone TEXT,
        discount_minor BIGINT NOT NULL,
        branch TEXT,
        counter TEXT,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS promo_usage_tenant_promo ON promotion_usage (tenant_id, promotion_id)`,
      `CREATE INDEX IF NOT EXISTS promo_usage_invoice ON promotion_usage (tenant_id, invoice_id)`,
      `CREATE INDEX IF NOT EXISTS promo_usage_customer ON promotion_usage (tenant_id, party_id, promotion_id)`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS applied_promotions JSONB NOT NULL DEFAULT '[]'::jsonb`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS promotion_discount_minor BIGINT NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: 36,
    statements: [
      `CREATE TABLE IF NOT EXISTS stock_transfers (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        transfer_number TEXT NOT NULL,
        from_branch TEXT NOT NULL,
        to_branch TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'requested', 'approved', 'in_transit', 'partially_received', 'received', 'completed', 'rejected', 'cancelled')),
        transfer_date DATE NOT NULL DEFAULT CURRENT_DATE,
        requested_by TEXT NOT NULL REFERENCES users(id),
        approved_by TEXT REFERENCES users(id),
        approved_at TIMESTAMPTZ,
        dispatched_by TEXT REFERENCES users(id),
        dispatched_at TIMESTAMPTZ,
        received_by TEXT REFERENCES users(id),
        received_at TIMESTAMPTZ,
        notes TEXT,
        metadata JSONB NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS stock_transfers_number_uq ON stock_transfers (tenant_id, transfer_number)`,
      `CREATE INDEX IF NOT EXISTS stock_transfers_tenant_status ON stock_transfers (tenant_id, status)`,
      `CREATE INDEX IF NOT EXISTS stock_transfers_from_branch ON stock_transfers (tenant_id, from_branch)`,
      `CREATE INDEX IF NOT EXISTS stock_transfers_to_branch ON stock_transfers (tenant_id, to_branch)`,
      `CREATE TABLE IF NOT EXISTS stock_transfer_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        transfer_id TEXT NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL REFERENCES items(id),
        qty_milli BIGINT NOT NULL CHECK (qty_milli > 0),
        received_qty_milli BIGINT NOT NULL DEFAULT 0 CHECK (received_qty_milli >= 0),
        discrepancy_milli BIGINT NOT NULL DEFAULT 0,
        discrepancy_reason TEXT,
        unit TEXT NOT NULL DEFAULT 'pcs',
        batch_no TEXT,
        expiry TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS stock_transfer_lines_transfer_id ON stock_transfer_lines (tenant_id, transfer_id)`,
      `CREATE INDEX IF NOT EXISTS stock_transfer_lines_item_id ON stock_transfer_lines (tenant_id, item_id)`,
    ],
  },
  {
    version: 37,
    statements: [
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
      `ALTER TABLE users ALTER COLUMN email DROP NOT NULL`,
      `ALTER TABLE branches ADD COLUMN IF NOT EXISTS gstin TEXT`,
      `ALTER TABLE branches ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE'`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS created_by TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
      `CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_uq ON users (lower(username)) WHERE username IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS counters (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        code TEXT NOT NULL,
        login_username TEXT,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, code)
      )`,
      `CREATE INDEX IF NOT EXISTS counters_tenant_branch ON counters (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS counters_tenant_status ON counters (tenant_id, status)`,
    ],
  },
  {
    version: 38,
    statements: [
      `ALTER TABLE counters ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ`,
      `ALTER TABLE counters ADD COLUMN IF NOT EXISTS created_by TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS counter_id TEXT REFERENCES counters(id) ON DELETE SET NULL`,
      `CREATE INDEX IF NOT EXISTS users_counter_id_idx ON users (counter_id)`,
    ],
  },
  {
    version: 39,
    statements: [
      `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check`,
      `ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner','manager','cashier','accountant','counter'))`,
    ],
  },
  {
    version: 40,
    statements: [
      `CREATE TABLE IF NOT EXISTS email_logs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        to_email TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('WELCOME','RESET_PASSWORD','RESEND')),
        status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','SENT','FAILED')),
        error_message TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        sent_at TIMESTAMPTZ,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS email_logs_tenant_user ON email_logs (tenant_id, user_id)`,
      `CREATE INDEX IF NOT EXISTS email_logs_tenant_status ON email_logs (tenant_id, status)`,
      `CREATE INDEX IF NOT EXISTS email_logs_to_email ON email_logs (to_email)`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS branch_name_snapshot TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS counter_name_snapshot TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cashier_name_snapshot TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS branch_name_snapshot TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS counter_name_snapshot TEXT`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS cashier_name_snapshot TEXT`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS branch_name_snapshot TEXT`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS counter_name_snapshot TEXT`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS cashier_name_snapshot TEXT`,
    ],
  },
  {
    version: 41,
    statements: [
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS owner_email TEXT`,
      `ALTER TABLE email_logs DROP CONSTRAINT IF EXISTS email_logs_type_check`,
      `ALTER TABLE email_logs ADD CONSTRAINT email_logs_type_check CHECK (type IN ('WELCOME','RESET_PASSWORD','RESEND','DELETION_ALERT'))`,
    ],
  },
  {
    version: 42,
    statements: [
      `ALTER TABLE product_barcodes ADD COLUMN IF NOT EXISTS barcode_type TEXT NOT NULL DEFAULT 'INTERNAL'`,
      `DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_barcodes_barcode_type_check') THEN
          ALTER TABLE product_barcodes ADD CONSTRAINT product_barcodes_barcode_type_check CHECK (barcode_type IN ('INTERNAL', 'MANUFACTURER'));
        END IF;
      END $$;`,
      `ALTER TABLE product_barcodes ADD COLUMN IF NOT EXISTS is_primary BOOLEAN DEFAULT false`,
      `ALTER TABLE product_barcodes ALTER COLUMN is_primary DROP NOT NULL`,
      `ALTER TABLE product_barcodes ALTER COLUMN is_primary SET DEFAULT false`,
    ],
  },
  {
    version: 43,
    statements: [
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS expense_number TEXT`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS expense_date TEXT DEFAULT CURRENT_DATE::text`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS notes TEXT`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS supplier_id TEXT REFERENCES parties(id)`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS supplier_name TEXT`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS supplier_gstin TEXT`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS supplier_invoice_number TEXT`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS supplier_invoice_date TEXT`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS tax_inclusive BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS tax_rate_bp INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS taxable_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS cgst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS sgst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS igst_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS total_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'cash'`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'paid'`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS paid_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS balance_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS gst_treatment TEXT NOT NULL DEFAULT 'exempt'`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS itc_eligibility TEXT NOT NULL DEFAULT 'ineligible'`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS itc_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'posted'`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS void_reason TEXT`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS voided_by TEXT REFERENCES users(id)`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
      `CREATE UNIQUE INDEX IF NOT EXISTS expenses_tenant_num_uq ON expenses (tenant_id, expense_number) WHERE expense_number IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS expenses_tenant_date ON expenses (tenant_id, expense_date DESC)`,
      `CREATE INDEX IF NOT EXISTS expenses_tenant_category ON expenses (tenant_id, category)`,
      `CREATE INDEX IF NOT EXISTS expenses_tenant_supplier ON expenses (tenant_id, supplier_id)`,
    ],
  },
  {
    version: 44,
    statements: [
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ`,
      `CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS password_reset_tokens_hash_idx ON password_reset_tokens (token_hash)`,
      `CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens (user_id)`,
      `ALTER TABLE email_logs DROP CONSTRAINT IF EXISTS email_logs_type_check`,
      `ALTER TABLE email_logs ADD CONSTRAINT email_logs_type_check CHECK (type IN ('WELCOME','RESET_PASSWORD','RESEND','DELETION_ALERT','FORGOT_PASSWORD'))`,
    ],
  },
  {
    version: 45,
    statements: [
      `UPDATE branches b
       SET manager_id = u.id, updated_at = now()
       FROM users u
       WHERE u.branch_id = b.id
         AND lower(u.role) IN ('manager', 'store_manager')
         AND u.tenant_id = b.tenant_id
         AND u.deleted_at IS NULL
         AND (b.manager_id IS NULL OR b.manager_id != u.id)`,
      `UPDATE users u
       SET branch_id = b.id, updated_at = now()
       FROM branches b
       WHERE b.manager_id = u.id
         AND lower(u.role) IN ('manager', 'store_manager')
         AND b.tenant_id = u.tenant_id
         AND b.deleted_at IS NULL
         AND (u.branch_id IS NULL OR u.branch_id != b.id)`,
      `UPDATE users u
       SET branch_id = b.id
       FROM branches b
       WHERE b.code = 'SKS_POR'
         AND (lower(u.email) LIKE '%srishakram%' OR lower(u.name) LIKE '%sri%')
         AND u.tenant_id = b.tenant_id
         AND lower(u.role) IN ('manager', 'store_manager')`,
      `UPDATE branches b
       SET manager_id = u.id
       FROM users u
       WHERE b.code = 'SKS_POR'
         AND (lower(u.email) LIKE '%srishakram%' OR lower(u.name) LIKE '%sri%')
         AND u.tenant_id = b.tenant_id
         AND lower(u.role) IN ('manager', 'store_manager')`,
      `UPDATE users u
       SET branch_id = b.id
       FROM branches b
       WHERE b.code = 'MAIN'
         AND (lower(u.email) LIKE '%manager@billing.local%' OR lower(u.name) LIKE '%kavitha%')
         AND u.tenant_id = b.tenant_id
         AND lower(u.role) IN ('manager', 'store_manager')`,
      `UPDATE branches b
       SET manager_id = u.id
       FROM users u
       WHERE b.code = 'MAIN'
         AND (lower(u.email) LIKE '%manager@billing.local%' OR lower(u.name) LIKE '%kavitha%')
         AND u.tenant_id = b.tenant_id
         AND lower(u.role) IN ('manager', 'store_manager')`,
    ],
  },
  {
    version: 46,
    statements: [
      // 1. Drop unused branch_inventory table and view
      `DROP VIEW IF EXISTS v_branch_inventory CASCADE`,
      `DROP TABLE IF EXISTS branch_inventory CASCADE`,

      // 2. Ensure branch_id exists on all branch-scoped tables
      `ALTER TABLE items ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE parties ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE stock_moves ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE cash_movements ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE categories ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE promotions ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE product_barcodes ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE stock_counts ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE stock_count_lines ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE payment_allocations ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE credit_allocations ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE supplier_payment_allocations ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE purchase_lines ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,
      `ALTER TABLE number_series ADD COLUMN IF NOT EXISTS branch_id TEXT REFERENCES branches(id)`,

      // 3. Backfill branch_id from relationships or MAIN branch if rows exist
      `UPDATE items SET branch_id = (SELECT id FROM branches WHERE tenant_id = items.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE parties SET branch_id = (SELECT id FROM branches WHERE tenant_id = parties.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE invoices SET branch_id = (SELECT id FROM branches WHERE tenant_id = invoices.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE payments SET branch_id = (SELECT id FROM branches WHERE tenant_id = payments.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE shifts SET branch_id = (SELECT id FROM branches WHERE tenant_id = shifts.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE stock_moves SET branch_id = (SELECT id FROM branches WHERE tenant_id = stock_moves.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE purchases SET branch_id = (SELECT id FROM branches WHERE tenant_id = purchases.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE expenses SET branch_id = (SELECT id FROM branches WHERE tenant_id = expenses.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE cash_movements SET branch_id = (SELECT id FROM branches WHERE tenant_id = cash_movements.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE categories SET branch_id = (SELECT id FROM branches WHERE tenant_id = categories.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE promotions SET branch_id = (SELECT id FROM branches WHERE tenant_id = promotions.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE product_barcodes pb SET branch_id = i.branch_id FROM items i WHERE pb.product_id = i.id AND pb.branch_id IS NULL`,
      `UPDATE product_barcodes SET branch_id = (SELECT id FROM branches WHERE tenant_id = product_barcodes.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE stock_adjustments SET branch_id = (SELECT id FROM branches WHERE tenant_id = stock_adjustments.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE stock_counts SET branch_id = (SELECT id FROM branches WHERE tenant_id = stock_counts.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE stock_count_lines scl SET branch_id = sc.branch_id FROM stock_counts sc WHERE scl.count_id = sc.id AND scl.branch_id IS NULL`,
      `UPDATE stock_count_lines SET branch_id = (SELECT id FROM branches WHERE tenant_id = stock_count_lines.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE payment_allocations pa SET branch_id = p.branch_id FROM payments p WHERE pa.payment_id = p.id AND pa.branch_id IS NULL`,
      `UPDATE payment_allocations SET branch_id = (SELECT id FROM branches WHERE tenant_id = payment_allocations.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE credit_allocations ca SET branch_id = inv.branch_id FROM invoices inv WHERE ca.credit_note_id = inv.id AND ca.branch_id IS NULL`,
      `UPDATE credit_allocations SET branch_id = (SELECT id FROM branches WHERE tenant_id = credit_allocations.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE supplier_payment_allocations spa SET branch_id = p.branch_id FROM payments p WHERE spa.payment_id = p.id AND spa.branch_id IS NULL`,
      `UPDATE supplier_payment_allocations SET branch_id = (SELECT id FROM branches WHERE tenant_id = supplier_payment_allocations.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE invoice_lines il SET branch_id = inv.branch_id FROM invoices inv WHERE il.invoice_id = inv.id AND il.branch_id IS NULL`,
      `UPDATE invoice_lines SET branch_id = (SELECT id FROM branches WHERE tenant_id = invoice_lines.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE purchase_lines pl SET branch_id = p.branch_id FROM purchases p WHERE pl.purchase_id = p.id AND pl.branch_id IS NULL`,
      `UPDATE purchase_lines SET branch_id = (SELECT id FROM branches WHERE tenant_id = purchase_lines.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,
      `UPDATE number_series SET branch_id = (SELECT id FROM branches WHERE tenant_id = number_series.tenant_id ORDER BY code = 'MAIN' DESC LIMIT 1) WHERE branch_id IS NULL`,

      // 4. Set NOT NULL on all branch_id columns
      `ALTER TABLE items ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE parties ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE invoices ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE payments ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE shifts ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE stock_moves ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE purchases ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE expenses ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE cash_movements ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE categories ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE promotions ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE product_barcodes ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE stock_adjustments ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE stock_counts ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE stock_count_lines ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE payment_allocations ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE credit_allocations ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE supplier_payment_allocations ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE invoice_lines ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE purchase_lines ALTER COLUMN branch_id SET NOT NULL`,
      `ALTER TABLE number_series ALTER COLUMN branch_id SET NOT NULL`,

      // 5. Update number_series primary key
      `ALTER TABLE number_series DROP CONSTRAINT IF EXISTS number_series_pkey`,
      `ALTER TABLE number_series ADD PRIMARY KEY (tenant_id, branch_id, series)`,

      // 6. Replace company-wide unique indexes with branch-scoped unique indexes
      `DROP INDEX IF EXISTS categories_name_uq`,
      `CREATE UNIQUE INDEX IF NOT EXISTS categories_branch_name_uq ON categories (tenant_id, branch_id, lower(name))`,

      `DROP INDEX IF EXISTS items_barcode_uq`,
      `CREATE UNIQUE INDEX IF NOT EXISTS items_branch_barcode_uq ON items (tenant_id, branch_id, barcode) WHERE barcode IS NOT NULL AND barcode <> ''`,

      `DROP INDEX IF EXISTS product_barcodes_uq`,
      `DROP INDEX IF EXISTS product_barcodes_tenant_id_barcode_key`,
      `CREATE UNIQUE INDEX IF NOT EXISTS product_barcodes_branch_barcode_uq ON product_barcodes (tenant_id, branch_id, barcode)`,

      `DROP INDEX IF EXISTS items_sku`,
      `CREATE UNIQUE INDEX IF NOT EXISTS items_branch_sku_uq ON items (tenant_id, branch_id, sku) WHERE sku IS NOT NULL AND sku <> ''`,

      `DROP INDEX IF EXISTS idx_parties_phone`,
      `CREATE UNIQUE INDEX IF NOT EXISTS parties_branch_phone_customer_uq ON parties (tenant_id, branch_id, phone) WHERE type = 'customer' AND phone IS NOT NULL AND phone <> ''`,

      `CREATE UNIQUE INDEX IF NOT EXISTS parties_branch_gstin_supplier_uq ON parties (tenant_id, branch_id, gstin) WHERE type = 'supplier' AND gstin IS NOT NULL AND gstin <> ''`,

      // 7. Composite indexes on (tenant_id, branch_id) for every branch-scoped table
      `CREATE INDEX IF NOT EXISTS idx_categories_tenant_branch ON categories (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_items_tenant_branch ON items (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_parties_tenant_branch ON parties (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_invoices_tenant_branch ON invoices (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_payments_tenant_branch ON payments (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_shifts_tenant_branch ON shifts (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_stock_moves_tenant_branch ON stock_moves (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_purchases_tenant_branch ON purchases (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_expenses_tenant_branch ON expenses (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_cash_movements_tenant_branch ON cash_movements (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_promotions_tenant_branch ON promotions (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_product_barcodes_tenant_branch ON product_barcodes (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_stock_adjustments_tenant_branch ON stock_adjustments (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_stock_counts_tenant_branch ON stock_counts (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_payment_allocations_tenant_branch ON payment_allocations (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_credit_allocations_tenant_branch ON credit_allocations (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_payment_allocations_tenant_branch ON supplier_payment_allocations (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_number_series_tenant_branch ON number_series (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_invoice_lines_tenant_branch ON invoice_lines (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_purchase_lines_tenant_branch ON purchase_lines (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_stock_count_lines_tenant_branch ON stock_count_lines (tenant_id, branch_id)`,
    ],
  },
  {
    version: 47,
    statements: [
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS attachment_name TEXT`,
      `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS attachment_data TEXT`,
    ],
  },
  {
    version: 48,
    statements: [
      `ALTER TABLE purchase_lines ALTER COLUMN item_id DROP NOT NULL`,
      `ALTER TABLE stock_transfer_lines ALTER COLUMN item_id DROP NOT NULL`,
      `ALTER TABLE items ALTER COLUMN branch_id DROP NOT NULL`,
    ],
  },
  {
    version: 49,
    statements: [
      `ALTER TABLE product_barcodes ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE stock_moves ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE categories ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE parties ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE stock_adjustments ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE stock_count_lines ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE stock_counts ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE purchase_lines ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE purchases ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE invoice_lines ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE invoices ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE payments ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE expenses ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE shifts ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE cash_movements ALTER COLUMN branch_id DROP NOT NULL`,
      `ALTER TABLE terminal_transactions ALTER COLUMN branch_id DROP NOT NULL`,
    ],
  },
  {
    version: 50,
    statements: [
      `CREATE TABLE IF NOT EXISTS sms_trials (
        tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
        status TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('inactive', 'active', 'expired', 'exhausted')),
        total_credits INTEGER NOT NULL DEFAULT 100,
        credits_used INTEGER NOT NULL DEFAULT 0,
        activated_at TIMESTAMPTZ,
        expires_at TIMESTAMPTZ,
        activated_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS sms_logs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT NOT NULL REFERENCES branches(id),
        invoice_id TEXT REFERENCES invoices(id),
        customer_name TEXT,
        mobile_number TEXT NOT NULL,
        message_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'delivered')),
        credit_type TEXT NOT NULL DEFAULT 'trial' CHECK (credit_type IN ('trial', 'paid')),
        gateway_provider TEXT NOT NULL DEFAULT 'fast2sms',
        gateway_message_id TEXT,
        gateway_response JSONB,
        error_message TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        sent_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sms_logs_tenant_branch ON sms_logs (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sms_logs_invoice ON sms_logs (tenant_id, invoice_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS sms_logs_tenant_invoice_uq ON sms_logs (tenant_id, invoice_id) WHERE invoice_id IS NOT NULL AND status IN ('sent', 'delivered', 'pending')`,
    ],
  },
  {
    version: 51,
    statements: [
      `CREATE TABLE IF NOT EXISTS sms_settings (
        tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
        provider TEXT NOT NULL DEFAULT 'msg91',
        api_key TEXT,
        sender_id TEXT,
        template_id TEXT,
        entity_id TEXT,
        auto_send_enabled BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `ALTER TABLE sms_logs ADD COLUMN IF NOT EXISTS customer_id TEXT REFERENCES parties(id) ON DELETE SET NULL`,
      `CREATE INDEX IF NOT EXISTS idx_sms_logs_customer ON sms_logs (tenant_id, customer_id)`,
    ],
  },
  {
    version: 52,
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_stock_moves_tenant_item_branch ON stock_moves (tenant_id, item_id, branch_id)`,
    ],
  },
  {
    version: 53,
    statements: [
      `ALTER TABLE items DROP COLUMN IF EXISTS min_stock_milli`,
    ],
  },
  {
    version: 54,
    statements: [
      `CREATE TABLE IF NOT EXISTS scheduled_sales_reports (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
        recipient_email TEXT NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        scheduled_time TEXT NOT NULL DEFAULT '22:00',
        last_sent_at TIMESTAMPTZ,
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sched_reports_tenant ON scheduled_sales_reports (tenant_id)`,
    ],
  },
  {
    version: 55,
    statements: [
      // 1. Drop existing global or full-table unique indexes on product_barcodes
      `DROP INDEX IF EXISTS product_barcodes_uq`,
      `DROP INDEX IF EXISTS product_barcodes_tenant_id_barcode_key`,
      `DROP INDEX IF EXISTS product_barcodes_branch_barcode_uq`,
      `DROP INDEX IF EXISTS product_barcodes_internal_branch_uq`,

      // 2. Composite key for internal barcodes only: UNIQUE (branch_id, barcode) WHERE barcode_type = 'INTERNAL'
      `CREATE UNIQUE INDEX IF NOT EXISTS product_barcodes_internal_branch_uq
       ON product_barcodes (branch_id, barcode)
       WHERE barcode_type = 'INTERNAL' AND branch_id IS NOT NULL`,

      // 3. Composite lookup index on (tenant_id, branch_id, barcode)
      `CREATE INDEX IF NOT EXISTS idx_product_barcodes_branch_lookup
       ON product_barcodes (tenant_id, branch_id, barcode)`,
    ],
  },
  {
    version: 56,
    statements: [
      // 1. Drop any legacy global unique constraint or index on items(sku)
      `DROP INDEX IF EXISTS items_sku`,
      `DROP INDEX IF EXISTS items_tenant_sku_uq`,
      `DROP INDEX IF EXISTS items_branch_sku_uq`,

      // 2. Ensure every item has a branch_id assigned (defaulting to MAIN or oldest branch if missing)
      `UPDATE items SET branch_id = (SELECT id FROM branches WHERE tenant_id = items.tenant_id ORDER BY (code = 'MAIN') DESC, created_at ASC LIMIT 1) WHERE branch_id IS NULL`,

      // 3. Create branch-level unique index on (branch_id, sku)
      `CREATE UNIQUE INDEX IF NOT EXISTS items_branch_sku_uq
       ON items (branch_id, sku)
       WHERE branch_id IS NOT NULL AND sku IS NOT NULL AND sku <> ''`,

      // 4. Index for fast branch-level SKU search/lookup
      `CREATE INDEX IF NOT EXISTS idx_items_tenant_branch_sku
       ON items (tenant_id, branch_id, lower(sku))`,
    ],
  },
  {
    version: 57,
    statements: [
      // 1. Add barcode_type column to items table if not present
      `ALTER TABLE items ADD COLUMN IF NOT EXISTS barcode_type TEXT DEFAULT 'INTERNAL' CHECK (barcode_type IN ('INTERNAL', 'MANUFACTURER'))`,

      // 2. Backfill barcode_type on items from product_barcodes
      `UPDATE items SET barcode_type = COALESCE(
         (SELECT pb.barcode_type FROM product_barcodes pb
          WHERE pb.tenant_id = items.tenant_id AND pb.product_id = items.id AND pb.barcode = items.barcode
          ORDER BY (pb.branch_id = items.branch_id) DESC, pb.created_at DESC LIMIT 1),
         'INTERNAL'
       ) WHERE barcode IS NOT NULL AND barcode <> ''`,

      // 3. Composite index for fast item barcode lookup
      `CREATE INDEX IF NOT EXISTS idx_items_tenant_branch_barcode_type
       ON items (tenant_id, branch_id, barcode, barcode_type)`,
    ],
  },
  {
    version: 58,
    statements: [
      // 1. Index on stock_transfers for fast destination branch synchronization lookups
      `CREATE INDEX IF NOT EXISTS idx_stock_transfers_destination_sync
       ON stock_transfers (tenant_id, to_branch, status)`,

      // 2. Reconcile primary barcodes in product_barcodes for destination branches of completed/received stock transfers
      `INSERT INTO product_barcodes (id, tenant_id, branch_id, product_id, barcode, barcode_type, created_at)
       SELECT
         'bc_' || substr(md5(random()::text || clock_timestamp()::text || row_number() over()::text), 1, 16),
         st.tenant_id,
         COALESCE(tb.id, st.to_branch),
         stl.item_id,
         i.barcode,
         COALESCE(i.barcode_type, 'MANUFACTURER'),
         now()
       FROM stock_transfers st
       JOIN stock_transfer_lines stl ON stl.transfer_id = st.id
       JOIN items i ON i.id = stl.item_id AND i.tenant_id = st.tenant_id
       LEFT JOIN branches tb ON tb.tenant_id = st.tenant_id AND (tb.id = st.to_branch OR tb.code = st.to_branch)
       WHERE st.status IN ('completed', 'received', 'partially_received')
         AND i.barcode IS NOT NULL AND i.barcode <> ''
         AND NOT EXISTS (
           SELECT 1 FROM product_barcodes pb
           WHERE pb.tenant_id = st.tenant_id
             AND pb.branch_id = COALESCE(tb.id, st.to_branch)
             AND pb.product_id = stl.item_id
             AND pb.barcode = i.barcode
         )
         AND NOT EXISTS (
           SELECT 1 FROM product_barcodes pb2
           WHERE pb2.tenant_id = st.tenant_id
             AND pb2.branch_id = COALESCE(tb.id, st.to_branch)
             AND pb2.barcode = i.barcode
             AND pb2.barcode_type = 'INTERNAL'
             AND pb2.product_id <> stl.item_id
         )`,

      // 3. Reconcile secondary product_barcodes for destination branches of completed/received stock transfers
      `INSERT INTO product_barcodes (id, tenant_id, branch_id, product_id, barcode, barcode_type, created_at)
       SELECT
         'bc_' || substr(md5(random()::text || clock_timestamp()::text || row_number() over()::text), 1, 16),
         st.tenant_id,
         COALESCE(tb.id, st.to_branch),
         stl.item_id,
         src_pb.barcode,
         src_pb.barcode_type,
         now()
       FROM stock_transfers st
       JOIN stock_transfer_lines stl ON stl.transfer_id = st.id
       JOIN product_barcodes src_pb ON src_pb.product_id = stl.item_id AND src_pb.tenant_id = st.tenant_id
       LEFT JOIN branches tb ON tb.tenant_id = st.tenant_id AND (tb.id = st.to_branch OR tb.code = st.to_branch)
       WHERE st.status IN ('completed', 'received', 'partially_received')
         AND NOT EXISTS (
           SELECT 1 FROM product_barcodes pb
           WHERE pb.tenant_id = st.tenant_id
             AND pb.branch_id = COALESCE(tb.id, st.to_branch)
             AND pb.product_id = stl.item_id
             AND pb.barcode = src_pb.barcode
         )
         AND NOT EXISTS (
           SELECT 1 FROM product_barcodes pb2
           WHERE pb2.tenant_id = st.tenant_id
             AND pb2.branch_id = COALESCE(tb.id, st.to_branch)
             AND pb2.barcode = src_pb.barcode
             AND pb2.barcode_type = 'INTERNAL'
             AND pb2.product_id <> stl.item_id
         )`,

      // 4. Ensure no duplicate barcode rows for the same product and branch
      `DELETE FROM product_barcodes a
       USING product_barcodes b
       WHERE a.id > b.id
         AND a.tenant_id = b.tenant_id
         AND a.branch_id = b.branch_id
         AND a.product_id = b.product_id
         AND a.barcode = b.barcode`,
    ],
  },
  {
    version: 59,
    statements: [
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS logo_url TEXT`,
    ],
  },
  {
    version: 60,
    statements: [
      // 1. Remove global (tenant_id, code) constraint from counters if present
      `ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_tenant_id_code_key`,

      // 2. Safely deduplicate any identical code or name within the same branch
      `DELETE FROM counters a
       USING counters b
       WHERE a.id > b.id
         AND a.tenant_id = b.tenant_id
         AND a.branch_id = b.branch_id
         AND (upper(a.code) = upper(b.code) OR lower(a.name) = lower(b.name))`,

      // 3. Composite unique index: counter code unique per branch
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_counters_tenant_branch_code
       ON counters (tenant_id, branch_id, upper(code))`,

      // 4. Composite unique index: counter name unique per branch
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_counters_tenant_branch_name
       ON counters (tenant_id, branch_id, lower(name))`,
    ],
  },
  {
    version: 61,
    statements: [
      // 1. Add counter_id column to invoices, payments, and shifts referencing counters(id)
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS counter_id TEXT REFERENCES counters(id) ON DELETE SET NULL`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS counter_id TEXT REFERENCES counters(id) ON DELETE SET NULL`,
      `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS counter_id TEXT REFERENCES counters(id) ON DELETE SET NULL`,

      // 2. Create composite indexes on (tenant_id, branch_id, counter_id)
      `CREATE INDEX IF NOT EXISTS idx_invoices_tenant_branch_counter_id ON invoices (tenant_id, branch_id, counter_id)`,
      `CREATE INDEX IF NOT EXISTS idx_payments_tenant_branch_counter_id ON payments (tenant_id, branch_id, counter_id)`,
      `CREATE INDEX IF NOT EXISTS idx_shifts_tenant_branch_counter_id ON shifts (tenant_id, branch_id, counter_id)`,

      // 3. Safe historical reconciliation: link existing rows with counter_id when exact match exists in the branch
      `UPDATE invoices i
       SET counter_id = c.id,
           counter_name_snapshot = COALESCE(i.counter_name_snapshot, c.name)
       FROM counters c
       WHERE i.counter_id IS NULL
         AND i.tenant_id = c.tenant_id
         AND i.branch_id = c.branch_id
         AND (upper(c.code) = upper(i.counter) OR lower(c.name) = lower(i.counter))`,

      `UPDATE payments p
       SET counter_id = c.id,
           counter_name_snapshot = COALESCE(p.counter_name_snapshot, c.name)
       FROM counters c
       WHERE p.counter_id IS NULL
         AND p.tenant_id = c.tenant_id
         AND p.branch_id = c.branch_id
         AND (upper(c.code) = upper(p.counter) OR lower(c.name) = lower(p.counter))`,

      `UPDATE shifts s
       SET counter_id = c.id,
           counter_name_snapshot = COALESCE(s.counter_name_snapshot, c.name)
       FROM counters c
       WHERE s.counter_id IS NULL
         AND s.tenant_id = c.tenant_id
         AND s.branch_id = c.branch_id
         AND (upper(c.code) = upper(s.counter) OR lower(c.name) = lower(s.counter))`,
    ],
  },
  {
    version: 62,
    statements: [
      // 1. Remove permanent counter assignments: drop NOT NULL and DEFAULT on users.assigned_counter
      `ALTER TABLE users ALTER COLUMN assigned_counter DROP NOT NULL`,
      `ALTER TABLE users ALTER COLUMN assigned_counter DROP DEFAULT`,

      // 2. Clear permanent cashier-to-counter assignments so cashiers select their counter dynamically on login
      `UPDATE users SET counter_id = NULL, assigned_counter = NULL`,

      // 3. Clear lingering counter assignments on closed historical shifts
      `UPDATE shifts SET counter_id = NULL WHERE status = 'closed'`,

      // 4. Index for fast branch counter lookup by status
      `CREATE INDEX IF NOT EXISTS idx_counters_tenant_branch_status ON counters (tenant_id, branch_id, status)`,
    ],
  },
  {
    version: 63,
    statements: [
      // 1. Day Closings table for branch-level daily financial, cash and sales reconciliation
      `CREATE TABLE IF NOT EXISTS day_closings (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT NOT NULL,
        bdate TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'closed' CHECK (status IN ('closed', 'reopened')),
        opening_cash_minor BIGINT NOT NULL DEFAULT 0,
        cash_sales_minor BIGINT NOT NULL DEFAULT 0,
        cash_refunds_minor BIGINT NOT NULL DEFAULT 0,
        cash_expenses_minor BIGINT NOT NULL DEFAULT 0,
        cash_in_minor BIGINT NOT NULL DEFAULT 0,
        cash_out_minor BIGINT NOT NULL DEFAULT 0,
        expected_cash_minor BIGINT NOT NULL DEFAULT 0,
        actual_cash_minor BIGINT NOT NULL DEFAULT 0,
        variance_minor BIGINT NOT NULL DEFAULT 0,
        gross_sales_minor BIGINT NOT NULL DEFAULT 0,
        returns_total_minor BIGINT NOT NULL DEFAULT 0,
        net_sales_minor BIGINT NOT NULL DEFAULT 0,
        invoices_count INTEGER NOT NULL DEFAULT 0,
        returns_count INTEGER NOT NULL DEFAULT 0,
        exchanges_count INTEGER NOT NULL DEFAULT 0,
        refunds_count INTEGER NOT NULL DEFAULT 0,
        cogs_minor BIGINT NOT NULL DEFAULT 0,
        returned_cogs_minor BIGINT NOT NULL DEFAULT 0,
        net_cogs_minor BIGINT NOT NULL DEFAULT 0,
        gross_profit_minor BIGINT NOT NULL DEFAULT 0,
        operating_expenses_minor BIGINT NOT NULL DEFAULT 0,
        net_profit_minor BIGINT NOT NULL DEFAULT 0,
        collections_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
        returns_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
        exchanges_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
        remarks TEXT,
        closed_by TEXT NOT NULL REFERENCES users(id),
        verified_by TEXT REFERENCES users(id),
        closed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, branch_id, bdate)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_day_closings_tenant_bdate ON day_closings (tenant_id, bdate DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_day_closings_branch ON day_closings (tenant_id, branch_id, bdate DESC)`,

      // 2. Customer Store Credits liability ledger
      `CREATE TABLE IF NOT EXISTS store_credits (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        party_id TEXT NOT NULL REFERENCES parties(id),
        credit_note_id TEXT REFERENCES invoices(id),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        balance_minor BIGINT NOT NULL CHECK (balance_minor >= 0),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'exhausted', 'expired', 'voided')),
        reference_no TEXT,
        expiry_date TEXT,
        notes TEXT,
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_store_credits_tenant_party ON store_credits (tenant_id, party_id)`,
      `CREATE INDEX IF NOT EXISTS idx_store_credits_status ON store_credits (tenant_id, status)`,

      // 3. Detailed Refund Transactions tracking
      `CREATE TABLE IF NOT EXISTS refund_transactions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        credit_note_id TEXT NOT NULL REFERENCES invoices(id),
        orig_invoice_id TEXT REFERENCES invoices(id),
        party_id TEXT REFERENCES parties(id),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        method TEXT NOT NULL CHECK (method IN ('cash', 'upi', 'bank', 'card', 'original', 'store_credit')),
        reference_no TEXT,
        bdate TEXT NOT NULL,
        shift_id TEXT REFERENCES shifts(id),
        notes TEXT,
        processed_by TEXT NOT NULL REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_refund_transactions_tenant_date ON refund_transactions (tenant_id, bdate DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_refund_transactions_cn ON refund_transactions (tenant_id, credit_note_id)`,

      // 4. Exchange & Day Closed flags on invoices
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS shift_id TEXT REFERENCES shifts(id)`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS exchange_id TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS is_exchange BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS exchange_adjusted_minor BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS is_day_closed BOOLEAN NOT NULL DEFAULT FALSE`,
      `CREATE INDEX IF NOT EXISTS idx_invoices_exchange_id ON invoices (tenant_id, exchange_id) WHERE exchange_id IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS idx_invoices_bdate_kind ON invoices (tenant_id, bdate, kind, status)`,

      // 5. Line item condition and purchase cost snapshot on invoice_lines
      `ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS item_condition TEXT DEFAULT 'resellable'`,
      `ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS cost_minor BIGINT NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: 64,
    statements: [
      // 1. Wholesale pricing and minimum wholesale quantity for items
      `ALTER TABLE items ADD COLUMN IF NOT EXISTS wholesale_price_minor BIGINT DEFAULT NULL`,
      `ALTER TABLE items ADD COLUMN IF NOT EXISTS min_wholesale_qty_milli BIGINT DEFAULT NULL`,

      // 2. Invoice profiles on tenants (retail & wholesale profiles)
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS invoice_profiles JSONB DEFAULT '{}'::jsonb`,

      // 3. Invoice type ('retail' | 'wholesale') and snapshot of active profile at billing
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS invoice_type TEXT NOT NULL DEFAULT 'retail'`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS profile_snapshot JSONB DEFAULT NULL`,

      // 4. Index for invoice type filtering
      `CREATE INDEX IF NOT EXISTS idx_invoices_tenant_type ON invoices (tenant_id, invoice_type)`,
    ],
  },
  {
    version: 65,
    statements: [
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS wholesale_business_name TEXT DEFAULT NULL`,
    ],
  },
  {
    version: 66,
    statements: [
      `CREATE TABLE IF NOT EXISTS supplier_invoice_mappings (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        supplier_id TEXT REFERENCES parties(id) ON DELETE SET NULL,
        supplier_name TEXT NOT NULL,
        supplier_gstin TEXT,
        mapping JSONB NOT NULL DEFAULT '{}'::jsonb,
        header_sample TEXT[] DEFAULT ARRAY[]::TEXT[],
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_inv_map_tenant ON supplier_invoice_mappings (tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_inv_map_sup ON supplier_invoice_mappings (tenant_id, supplier_id)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_inv_map_gstin ON supplier_invoice_mappings (tenant_id, lower(supplier_gstin))`,
    ],
  },
  {
    version: 67,
    statements: [
      // 1. Extend day_closings status constraint for full lifecycle ('open', 'submitted', 'approved', 'reopened', 'closed')
      `ALTER TABLE day_closings DROP CONSTRAINT IF EXISTS day_closings_status_check`,
      `ALTER TABLE day_closings ADD CONSTRAINT day_closings_status_check CHECK (status IN ('open', 'submitted', 'approved', 'reopened', 'closed'))`,

      // 2. Multi-shift, approval and audit tracking columns
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS shift_id TEXT REFERENCES shifts(id)`,
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS submitted_by TEXT REFERENCES users(id)`,
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ`,
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS approved_by TEXT REFERENCES users(id)`,
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`,
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS reopened_by TEXT REFERENCES users(id)`,
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS reopened_at TIMESTAMPTZ`,
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS reopen_reason TEXT`,

      // 3. Post-closing adjustments and late transaction audit trail
      `CREATE TABLE IF NOT EXISTS day_closing_adjustments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        day_closing_id TEXT NOT NULL REFERENCES day_closings(id),
        invoice_id TEXT REFERENCES invoices(id),
        adjustment_type TEXT NOT NULL,
        amount_minor BIGINT NOT NULL,
        reason TEXT NOT NULL,
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_day_closing_adj_tenant ON day_closing_adjustments (tenant_id, day_closing_id)`,
    ],
  },
  {
    version: 68,
    statements: [
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS cashier_id TEXT REFERENCES users(id)`,
      `CREATE INDEX IF NOT EXISTS idx_day_closings_cashier ON day_closings (tenant_id, branch_id, bdate, cashier_id)`,
    ],
  },
  {
    version: 69,
    statements: [
      `CREATE TABLE IF NOT EXISTS day_closing_schedules (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT NOT NULL,
        counter_id TEXT,
        expected_closing_time TEXT NOT NULL DEFAULT '22:00',
        first_reminder_minutes_before INT NOT NULL DEFAULT 30,
        second_reminder_minutes_before INT NOT NULL DEFAULT 15,
        final_reminder_at_closing BOOLEAN NOT NULL DEFAULT true,
        overdue_reminder_interval_minutes INT NOT NULL DEFAULT 30,
        auto_alert_overdue BOOLEAN NOT NULL DEFAULT true,
        enabled BOOLEAN NOT NULL DEFAULT true,
        last_reminder_sent_at TIMESTAMPTZ,
        last_reminder_type TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_dc_schedules_lookup ON day_closing_schedules (tenant_id, branch_id, counter_id)`,
      `CREATE TABLE IF NOT EXISTS day_closing_notifications (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT NOT NULL,
        counter_id TEXT,
        cashier_id TEXT,
        bdate DATE NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        is_read BOOLEAN NOT NULL DEFAULT false,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_dc_notif_tenant ON day_closing_notifications (tenant_id, branch_id, bdate)`,
      `CREATE INDEX IF NOT EXISTS idx_dc_notif_cashier ON day_closing_notifications (tenant_id, cashier_id, is_read)`,
    ],
  },
  {
    version: 70,
    statements: [
      `ALTER TABLE day_closings DROP CONSTRAINT IF EXISTS day_closings_tenant_id_branch_id_bdate_key`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_day_closings_tenant_branch_bdate_cashier ON day_closings (tenant_id, branch_id, bdate, COALESCE(cashier_id, 'CONSOLIDATED'))`,
    ],
  },
  {
    version: 71,
    statements: [
      `ALTER TABLE day_closings ADD COLUMN IF NOT EXISTS audit_summary JSONB DEFAULT '{}'::jsonb`,
    ],
  },
  {
    version: 72,
    statements: [
      `ALTER TABLE day_closing_notifications ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb`,
      `CREATE INDEX IF NOT EXISTS idx_dc_notif_created ON day_closing_notifications (tenant_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_dc_notif_branch ON day_closing_notifications (tenant_id, branch_id, created_at DESC)`,
    ],
  },
  {
    version: 73,
    statements: [
      `CREATE TABLE IF NOT EXISTS wholesale_customers (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT REFERENCES branches(id),
        name TEXT NOT NULL,
        company_name TEXT,
        contact_person TEXT,
        phone TEXT,
        email TEXT,
        gstin TEXT,
        state_code TEXT,
        billing_address TEXT,
        shipping_address TEXT,
        registration_type TEXT NOT NULL DEFAULT 'unregistered' CHECK (registration_type IN ('registered', 'unregistered')),
        credit_limit_minor BIGINT NOT NULL DEFAULT 0,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        custom JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS wholesale_customers_phone_uq ON wholesale_customers (tenant_id, phone) WHERE phone IS NOT NULL AND phone <> ''`,
      `CREATE UNIQUE INDEX IF NOT EXISTS wholesale_customers_gstin_uq ON wholesale_customers (tenant_id, gstin) WHERE gstin IS NOT NULL AND gstin <> ''`,
      `CREATE INDEX IF NOT EXISTS idx_wholesale_customers_name ON wholesale_customers (tenant_id, lower(name))`,
      `CREATE INDEX IF NOT EXISTS idx_wholesale_customers_created ON wholesale_customers (tenant_id, created_at DESC)`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS wholesale_customer_id TEXT REFERENCES wholesale_customers(id)`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS wholesale_customer_id TEXT REFERENCES wholesale_customers(id)`,
      `CREATE INDEX IF NOT EXISTS idx_invoices_wholesale_cust ON invoices (tenant_id, wholesale_customer_id)`,
      `CREATE INDEX IF NOT EXISTS idx_payments_wholesale_cust ON payments (tenant_id, wholesale_customer_id)`,
      `INSERT INTO wholesale_customers (
        id, tenant_id, branch_id, name, company_name, contact_person, phone, email, gstin, state_code,
        billing_address, shipping_address, registration_type, credit_limit_minor, active, custom, created_at, updated_at
      )
      SELECT DISTINCT ON (p.tenant_id, COALESCE(NULLIF(p.phone, ''), p.id))
        p.id,
        p.tenant_id,
        p.branch_id,
        p.name,
        COALESCE(p.custom->>'companyName', p.name),
        p.custom->>'contactPerson',
        p.phone,
        p.email,
        p.gstin,
        p.state_code,
        p.address,
        COALESCE(p.custom->>'shippingAddress', p.address),
        CASE WHEN p.gstin IS NOT NULL AND p.gstin <> '' THEN 'registered' ELSE 'unregistered' END,
        p.credit_limit_minor,
        p.active,
        p.custom,
        p.created_at,
        now()
      FROM parties p
      WHERE p.type = 'customer'
        AND p.custom->>'customerType' = 'wholesale'
      ORDER BY p.tenant_id, COALESCE(NULLIF(p.phone, ''), p.id), p.created_at DESC
      ON CONFLICT (id) DO NOTHING`,
      `UPDATE invoices inv
       SET wholesale_customer_id = wc.id
       FROM wholesale_customers wc
       WHERE inv.invoice_type = 'wholesale'
         AND inv.wholesale_customer_id IS NULL
         AND (
           inv.party_id = wc.id
           OR (inv.customer_phone IS NOT NULL AND inv.customer_phone = wc.phone)
           OR (inv.customer_gstin IS NOT NULL AND inv.customer_gstin = wc.gstin)
         )`,
    ],
  },
  {
    version: 74,
    statements: [
      `ALTER TABLE parties DROP CONSTRAINT IF EXISTS parties_type_check`,
      `ALTER TABLE parties ADD CONSTRAINT parties_type_check CHECK (type = ANY (ARRAY['customer'::text, 'supplier'::text, 'wholesale'::text]))`,
      `UPDATE parties
       SET type = 'wholesale'
       WHERE custom->>'customerType' = 'wholesale'
          OR id IN (SELECT id FROM wholesale_customers)`,
      `UPDATE invoices
       SET wholesale_customer_id = party_id
       WHERE invoice_type = 'wholesale'
         AND wholesale_customer_id IS NULL
         AND party_id IN (SELECT id FROM wholesale_customers)`,
      `UPDATE payments
       SET wholesale_customer_id = party_id
       WHERE wholesale_customer_id IS NULL
         AND party_id IN (SELECT id FROM wholesale_customers)`,
    ],
  },
  {
    version: 75,
    statements: [
      "CREATE TABLE IF NOT EXISTS role_module_access (\r\n        id TEXT PRIMARY KEY,\r\n        tenant_id TEXT NOT NULL REFERENCES tenants(id),\r\n        role TEXT NOT NULL,\r\n        module_key TEXT NOT NULL,\r\n        enabled BOOLEAN NOT NULL DEFAULT TRUE,\r\n        updated_by TEXT,\r\n        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),\r\n        created_at TIMESTAMPTZ NOT NULL DEFAULT now()\r\n      )",
      "CREATE UNIQUE INDEX IF NOT EXISTS role_module_access_role_mod_uq ON role_module_access (tenant_id, role, module_key)",
      "CREATE INDEX IF NOT EXISTS role_module_access_tenant_idx ON role_module_access (tenant_id, role)",
    ],
  },
  {
    version: 76,
    statements: [
      `ALTER TABLE categories ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now()`,
    ],
  },
  {
    version: 77,
    statements: [
      // 1. Ensure dedicated Store Manager Counter for every branch
      `INSERT INTO counters (id, tenant_id, branch_id, name, code, status, created_at, updated_at)
       SELECT 'cnt_' || substr(md5(b.id || '_mgr'), 1, 16), b.tenant_id, b.id, 'Manager Counter (' || b.code || ')', b.code || '-MGR', 'ACTIVE', now(), now()
       FROM branches b
       WHERE NOT EXISTS (
         SELECT 1 FROM counters c WHERE c.tenant_id = b.tenant_id AND c.branch_id = b.id AND (upper(c.code) = upper(b.code || '-MGR') OR lower(c.name) LIKE 'manager counter%')
       )
       ON CONFLICT (id) DO NOTHING`,

      // 2. Ensure strictly one dedicated Super Admin POS Counter per tenant (linked to MAIN branch or first branch)
      `INSERT INTO counters (id, tenant_id, branch_id, name, code, status, created_at, updated_at)
       SELECT 'cnt_' || substr(md5(b.id || '_admin'), 1, 16), b.tenant_id, b.id, 'Admin Counter', 'ADMIN-POS', 'ACTIVE', now(), now()
       FROM branches b
       WHERE (b.code = 'MAIN' OR b.id IN (SELECT id FROM branches b2 WHERE b2.tenant_id = b.tenant_id ORDER BY b2.created_at ASC LIMIT 1))
         AND NOT EXISTS (
           SELECT 1 FROM counters c WHERE c.tenant_id = b.tenant_id AND (upper(c.code) = 'ADMIN-POS' OR lower(c.name) LIKE 'admin counter%')
         )
       ON CONFLICT (id) DO NOTHING`,

      // 3. Keep branches.counters JSON array synchronized with dynamic counters table
      `UPDATE branches b
       SET counters = (
         SELECT json_agg(c.code ORDER BY c.code ASC)
         FROM counters c
         WHERE c.branch_id = b.id AND c.tenant_id = b.tenant_id AND c.status = 'ACTIVE'
       )
       WHERE EXISTS (
         SELECT 1 FROM counters c WHERE c.branch_id = b.id AND c.tenant_id = b.tenant_id
       )`,
    ],
  },
  {
    version: 78,
    statements: [
      `ALTER TABLE items ADD COLUMN IF NOT EXISTS deactivation_reason TEXT`,
      // Synchronize existing items: If stock <= 0 and track_stock = true, set active = false, deactivation_reason = 'out_of_stock'
      `UPDATE items
       SET active = false, deactivation_reason = 'out_of_stock', updated_at = now()
       WHERE track_stock = true
         AND active = true
         AND (
           SELECT COALESCE(SUM(sm.qty_milli), 0)
           FROM stock_moves sm
           WHERE sm.item_id = items.id
             AND sm.tenant_id = items.tenant_id
             AND (
               (items.branch_id IS NOT NULL AND (
                 sm.branch_id = items.branch_id
                 OR (sm.branch_id IS NULL AND (UPPER(sm.location) = UPPER(items.branch_id)))
               ))
               OR (items.branch_id IS NULL)
             )
             AND (sm.location IS NULL OR UPPER(sm.location) NOT IN ('DAMAGED', 'DEFECTIVE'))
         ) <= 0`,
      // If stock > 0, track_stock = true, and active is false due to out_of_stock, reactivate
      `UPDATE items
       SET active = true, deactivation_reason = NULL, updated_at = now()
       WHERE track_stock = true
         AND active = false
         AND deactivation_reason = 'out_of_stock'
         AND (
           SELECT COALESCE(SUM(sm.qty_milli), 0)
           FROM stock_moves sm
           WHERE sm.item_id = items.id
             AND sm.tenant_id = items.tenant_id
             AND (
               (items.branch_id IS NOT NULL AND (
                 sm.branch_id = items.branch_id
                 OR (sm.branch_id IS NULL AND (UPPER(sm.location) = UPPER(items.branch_id)))
               ))
               OR (items.branch_id IS NULL)
             )
             AND (sm.location IS NULL OR UPPER(sm.location) NOT IN ('DAMAGED', 'DEFECTIVE'))
         ) > 0`,
    ],
  },
  {
    version: 79,
    statements: [
      `ALTER TABLE items ALTER COLUMN tax_inclusive SET DEFAULT FALSE`,
      `UPDATE items SET tax_inclusive = FALSE WHERE tax_inclusive = TRUE`,
    ],
  },
  {
    version: 80,
    statements: [
      `CREATE TABLE IF NOT EXISTS subscription_plans (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        monthly_price_minor BIGINT NOT NULL DEFAULT 0,
        yearly_price_minor BIGINT NOT NULL DEFAULT 0,
        duration_days INTEGER NOT NULL DEFAULT 30,
        features JSONB NOT NULL DEFAULT '{}'::jsonb,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS customer_subscriptions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
        customer_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        plan_id TEXT NOT NULL REFERENCES subscription_plans(id),
        billing_cycle TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly','yearly','custom')),
        start_date TIMESTAMPTZ NOT NULL DEFAULT now(),
        expiry_date TIMESTAMPTZ NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','suspended','trial','cancelled')),
        payment_status TEXT NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('paid','pending','failed','trial','waived')),
        activated_by TEXT,
        activated_by_name TEXT,
        activated_at TIMESTAMPTZ,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS subscription_history (
        id TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL REFERENCES customer_subscriptions(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        customer_user_id TEXT,
        action TEXT NOT NULL,
        previous_plan_id TEXT,
        new_plan_id TEXT,
        previous_status TEXT,
        new_status TEXT,
        billing_cycle TEXT,
        amount_minor BIGINT NOT NULL DEFAULT 0,
        payment_status TEXT NOT NULL DEFAULT 'paid',
        payment_ref TEXT,
        start_date TIMESTAMPTZ,
        expiry_date TIMESTAMPTZ,
        performed_by TEXT,
        performed_by_name TEXT,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_customer_subscriptions_tenant ON customer_subscriptions (tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_customer_subscriptions_status_exp ON customer_subscriptions (status, expiry_date)`,
      `CREATE INDEX IF NOT EXISTS idx_subscription_history_tenant ON subscription_history (tenant_id, created_at DESC)`,
      `INSERT INTO subscription_plans (id, code, name, description, monthly_price_minor, yearly_price_minor, duration_days, features, active, sort_order)
       VALUES
         ('plan_standard', 'STANDARD', 'Standard', 'Essential retail POS billing, product catalog, and core accounts for single-store shops.', 99900, 999000, 30,
          '{"dashboard":true,"pos":true,"items":true,"barcode_management":false,"wholesale":false,"inventory":false,"stock_transfer":false,"accounts":true,"expenses":false,"gst":false,"promotions":false,"loyalty":false,"advanced_reports":false,"advanced_analytics":false,"user_management":true}'::jsonb,
          TRUE, 1),
         ('plan_pro', 'PRO', 'Pro', 'Growing store suite with barcode printing, inventory control, stock transfers, GST filing, expenses, loyalty & offers.', 249900, 2499000, 30,
          '{"dashboard":true,"pos":true,"items":true,"barcode_management":true,"wholesale":false,"inventory":true,"stock_transfer":true,"accounts":true,"expenses":true,"gst":true,"promotions":true,"loyalty":true,"advanced_reports":false,"advanced_analytics":false,"user_management":true}'::jsonb,
          TRUE, 2),
         ('plan_premium', 'PREMIUM', 'Premium', 'Complete enterprise suite unlocking wholesale B2B billing, advanced analytics, profit reports & all modules.', 499900, 4999000, 30,
          '{"dashboard":true,"pos":true,"items":true,"barcode_management":true,"wholesale":true,"inventory":true,"stock_transfer":true,"accounts":true,"expenses":true,"gst":true,"promotions":true,"loyalty":true,"advanced_reports":true,"advanced_analytics":true,"user_management":true}'::jsonb,
          TRUE, 3)
       ON CONFLICT (code) DO NOTHING`,
      `INSERT INTO customer_subscriptions (id, tenant_id, customer_user_id, plan_id, billing_cycle, start_date, expiry_date, status, payment_status, activated_by_name, activated_at, notes)
       SELECT
         'sub_' || t.id,
         t.id,
         (SELECT u.id FROM users u WHERE u.tenant_id = t.id AND u.role = 'owner' ORDER BY u.created_at ASC LIMIT 1),
         'plan_premium',
         'yearly',
         now(),
         now() + interval '365 days',
         'active',
         'paid',
         'System Migration',
         now(),
         'Initial subscription assigned during platform upgrade'
       FROM tenants t
       ON CONFLICT (tenant_id) DO NOTHING`,
      `INSERT INTO subscription_history (id, subscription_id, tenant_id, customer_user_id, action, new_plan_id, new_status, billing_cycle, amount_minor, payment_status, start_date, expiry_date, performed_by_name, notes)
       SELECT
         'subh_' || cs.tenant_id,
         cs.id,
         cs.tenant_id,
         cs.customer_user_id,
         'activated',
         cs.plan_id,
         cs.status,
         cs.billing_cycle,
         4999000,
         cs.payment_status,
         cs.start_date,
         cs.expiry_date,
         'System Migration',
         'Initial subscription seeded'
       FROM customer_subscriptions cs
       WHERE NOT EXISTS (SELECT 1 FROM subscription_history sh WHERE sh.subscription_id = cs.id)`,
      `UPDATE tenants SET plan = 'premium' WHERE plan IS NULL OR plan = 'free'`,
    ],
  },
  {
    version: 81,
    statements: [
      `CREATE TABLE IF NOT EXISTS temporary_product_sales (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        invoice_line_id TEXT NOT NULL REFERENCES invoice_lines(id) ON DELETE CASCADE,
        supplier_invoice_number TEXT NOT NULL,
        product_name TEXT NOT NULL,
        normalized_name TEXT NOT NULL,
        unit TEXT DEFAULT 'pcs',
        selling_price_minor BIGINT NOT NULL DEFAULT 0,
        sold_quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
        sold_qty_milli BIGINT NOT NULL DEFAULT 0,
        reconciled_quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
        reconciled_qty_milli BIGINT NOT NULL DEFAULT 0,
        remaining_quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
        remaining_qty_milli BIGINT NOT NULL DEFAULT 0,
        reconciliation_status TEXT NOT NULL DEFAULT 'pending' CHECK (reconciliation_status IN ('pending','partially_reconciled','reconciled')),
        matched_item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
        reconciled_purchase_id TEXT REFERENCES purchases(id) ON DELETE SET NULL,
        reconciled_at TIMESTAMPTZ,
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_temp_sales_lookup ON temporary_product_sales (tenant_id, upper(trim(supplier_invoice_number)), reconciliation_status)`,
      `CREATE INDEX IF NOT EXISTS idx_temp_sales_invoice ON temporary_product_sales (invoice_id)`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS is_late_sale BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS late_sale_reason TEXT`,
      `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS late_sale_entry_at TIMESTAMPTZ`,
      `ALTER TABLE stock_moves ADD COLUMN IF NOT EXISTS bdate TEXT`,
    ],
  },
  {
    version: 82,
    statements: [
      `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check`,
      `ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner','manager','cashier','accountant','counter','developer'))`,
      `ALTER TABLE customer_subscriptions DROP CONSTRAINT IF EXISTS customer_subscriptions_status_check`,
      `ALTER TABLE customer_subscriptions ADD CONSTRAINT customer_subscriptions_status_check CHECK (status IN ('new','trial','active','expired','suspended','cancelled'))`,
      `ALTER TABLE customer_subscriptions DROP CONSTRAINT IF EXISTS customer_subscriptions_payment_status_check`,
      `ALTER TABLE customer_subscriptions ADD CONSTRAINT customer_subscriptions_payment_status_check CHECK (payment_status IN ('pending','paid','failed','refunded','trial','waived'))`,
      `INSERT INTO tenants (id, name, business_type, owner_email) VALUES ('t_developer_platform', 'Atriowings Developer Platform', 'retail', 'developer@billing.local') ON CONFLICT (id) DO NOTHING`,
      `UPDATE subscription_plans
       SET monthly_price_minor = 49900,
           yearly_price_minor = 499000,
           description = 'POS Billing, Product Management, Inventory Management, Purchase Management & Basic Reports.',
           features = '{"dashboard":true,"pos":true,"items":true,"barcode_management":false,"wholesale":false,"inventory":true,"stock_transfer":false,"accounts":true,"expenses":false,"gst":false,"promotions":false,"loyalty":false,"advanced_reports":false,"advanced_analytics":false,"user_management":true}'::jsonb
       WHERE code = 'STANDARD'`,
      `UPDATE subscription_plans
       SET monthly_price_minor = 79900,
           yearly_price_minor = 799000,
           description = 'All Standard features plus Barcode Management, Wholesale Billing, Stock Transfer & Advanced Reports.',
           features = '{"dashboard":true,"pos":true,"items":true,"barcode_management":true,"wholesale":true,"inventory":true,"stock_transfer":true,"accounts":true,"expenses":false,"gst":true,"promotions":true,"loyalty":false,"advanced_reports":true,"advanced_analytics":false,"user_management":true}'::jsonb
       WHERE code = 'PRO'`,
      `UPDATE subscription_plans
       SET monthly_price_minor = 99900,
           yearly_price_minor = 999000,
           description = 'All Pro features plus Customer Loyalty, Expense Management & Advanced Analytics.',
           features = '{"dashboard":true,"pos":true,"items":true,"barcode_management":true,"wholesale":true,"inventory":true,"stock_transfer":true,"accounts":true,"expenses":true,"gst":true,"promotions":true,"loyalty":true,"advanced_reports":true,"advanced_analytics":true,"user_management":true}'::jsonb
       WHERE code = 'PREMIUM'`,
    ],
  },
  {
    version: 83,
    statements: [
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS module_overrides JSONB NOT NULL DEFAULT '{}'::jsonb`,
    ],
  },
  {
    version: 84,
    statements: [
      // Multi-Tenant Master Control Plane extensions on tenants (preserves all existing columns & rows)
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS shop_name TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS owner_name TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS email TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS mobile_number TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS database_name TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS database_host TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS encrypted_database_url TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS subscription_plan TEXT NOT NULL DEFAULT 'STANDARD'`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'active'`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'pending'`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS provisioning_status TEXT NOT NULL DEFAULT 'legacy_shared'`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS provisioning_error TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS provisioned_at TIMESTAMPTZ`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS neon_project_id TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS neon_branch_id TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS neon_role_name TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pending_admin_password_hash TEXT`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
      `UPDATE tenants
       SET shop_name = COALESCE(shop_name, name),
           email = COALESCE(email, owner_email),
           mobile_number = COALESCE(mobile_number, phone),
           subscription_plan = COALESCE(NULLIF(upper(plan), ''), 'STANDARD')
       WHERE shop_name IS NULL OR email IS NULL OR mobile_number IS NULL`,
      `UPDATE tenants t
       SET owner_name = COALESCE(t.owner_name, (
             SELECT u.name FROM users u WHERE u.tenant_id = t.id AND u.role = 'owner' ORDER BY u.created_at ASC LIMIT 1
           )),
           subscription_status = COALESCE((
             SELECT cs.status FROM customer_subscriptions cs WHERE cs.tenant_id = t.id LIMIT 1
           ), t.subscription_status),
           payment_status = COALESCE((
             SELECT cs.payment_status FROM customer_subscriptions cs WHERE cs.tenant_id = t.id LIMIT 1
           ), t.payment_status)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_tenants_database_name_uq ON tenants (database_name) WHERE database_name IS NOT NULL AND database_name <> ''`,
      `CREATE INDEX IF NOT EXISTS idx_tenants_email_lookup ON tenants (lower(email))`,
      `CREATE INDEX IF NOT EXISTS idx_tenants_provisioning_status ON tenants (provisioning_status, subscription_status)`,
      // Relax customer_subscriptions status check to support full multi-tenant provisioning lifecycle
      `ALTER TABLE customer_subscriptions DROP CONSTRAINT IF EXISTS customer_subscriptions_status_check`,
      `ALTER TABLE customer_subscriptions ADD CONSTRAINT customer_subscriptions_status_check CHECK (status IN ('new','pending_payment','payment_verified','provisioning','active','trial','expired','suspended','cancelled','provisioning_failed'))`,
      // Central user-to-tenant directory in Master DB for authenticating users stored in separate customer DBs
      `CREATE TABLE IF NOT EXISTS master_user_directory (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        email TEXT,
        username TEXT,
        employee_code TEXT,
        role TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_mud_tenant_user_uq ON master_user_directory (tenant_id, user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_mud_email ON master_user_directory (lower(email)) WHERE email IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS idx_mud_username ON master_user_directory (lower(username)) WHERE username IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS idx_mud_emp_code ON master_user_directory (upper(employee_code)) WHERE employee_code IS NOT NULL`,
      `INSERT INTO master_user_directory (id, tenant_id, user_id, email, username, employee_code, role, active)
       SELECT 'mud_' || md5(u.tenant_id || ':' || u.id), u.tenant_id, u.id, lower(u.email), lower(NULLIF(u.username, '')), upper(u.id), u.role, COALESCE(u.active, TRUE)
       FROM users u
       WHERE u.deleted_at IS NULL
       ON CONFLICT (tenant_id, user_id) DO NOTHING`,
      // Platform SaaS payment orders & idempotent payment gateway webhooks
      `CREATE TABLE IF NOT EXISTS platform_payment_orders (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        plan_code TEXT NOT NULL,
        billing_cycle TEXT NOT NULL DEFAULT 'monthly',
        amount_minor BIGINT NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'INR',
        gateway TEXT NOT NULL DEFAULT 'razorpay',
        gateway_order_id TEXT,
        gateway_payment_id TEXT,
        status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created','paid','failed')),
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        verified_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_platform_orders_tenant ON platform_payment_orders (tenant_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_platform_orders_gw_order ON platform_payment_orders (gateway_order_id)`,
      `CREATE TABLE IF NOT EXISTS platform_payment_webhook_events (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        gateway TEXT NOT NULL,
        event_type TEXT NOT NULL,
        tenant_id TEXT,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      // Provisioning audit trail (never stores credentials/URLs)
      `CREATE TABLE IF NOT EXISTS tenant_provisioning_logs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        database_name TEXT,
        database_host TEXT,
        step TEXT,
        error_message TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_tpl_tenant ON tenant_provisioning_logs (tenant_id, created_at DESC)`,
      // Public bill share-token index so /b/:token resolves across isolated customer DBs
      `CREATE TABLE IF NOT EXISTS master_bill_shares (
        share_token TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        invoice_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      // Independent per-tenant database backup records
      `CREATE TABLE IF NOT EXISTS tenant_backup_records (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        database_name TEXT,
        status TEXT NOT NULL,
        table_count INTEGER NOT NULL DEFAULT 0,
        total_rows INTEGER NOT NULL DEFAULT 0,
        file_path TEXT,
        error_message TEXT,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_tbr_tenant ON tenant_backup_records (tenant_id, created_at DESC)`,
    ],
  },
  {
    version: 85,
    statements: [
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS pro_store_option INTEGER`,
      `ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pro_store_option INTEGER`,
      `UPDATE subscription_plans
       SET features = COALESCE(features, '{}'::jsonb) || '{"photo_to_excel": false, "phone_scanner": false, "pos_camera": false}'::jsonb
       WHERE upper(code) = 'STANDARD'`,
      `UPDATE subscription_plans
       SET features = COALESCE(features, '{}'::jsonb) || '{"photo_to_excel": false, "phone_scanner": true, "pos_camera": false}'::jsonb
       WHERE upper(code) = 'PRO'`,
      `UPDATE subscription_plans
       SET features = COALESCE(features, '{}'::jsonb) || '{"photo_to_excel": true, "phone_scanner": true, "pos_camera": true}'::jsonb
       WHERE upper(code) = 'PREMIUM'`,
    ],
  },
  {
    version: 86,
    statements: [
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS requested_plan_id TEXT`,
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS requested_pro_store_option INTEGER`,
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS requested_billing_cycle TEXT`,
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS requested_payment_ref TEXT`,
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS requested_at TIMESTAMPTZ`,
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS request_notes TEXT`,
    ],
  },
  {
    version: 87,
    statements: [
      `UPDATE subscription_plans
       SET features = COALESCE(features, '{}'::jsonb) || '{"stock_report": false, "advanced_analytics": false}'::jsonb
       WHERE upper(code) = 'STANDARD'`,
      `UPDATE subscription_plans
       SET features = COALESCE(features, '{}'::jsonb) || '{"stock_report": false, "advanced_analytics": true}'::jsonb
       WHERE upper(code) = 'PRO'`,
      `UPDATE subscription_plans
       SET features = COALESCE(features, '{}'::jsonb) || '{"stock_report": true, "advanced_analytics": true}'::jsonb
       WHERE upper(code) = 'PREMIUM'`,
    ],
  },
  {
    version: 88,
    statements: [
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS limit_overrides JSONB DEFAULT '{}'::jsonb`,
    ],
  },
  {
    version: 89,
    statements: [
      `UPDATE subscription_plans
       SET features = COALESCE(features, '{}'::jsonb) || '{"customer_screen": false}'::jsonb
       WHERE upper(code) IN ('STANDARD', 'PRO', 'PREMIUM')`,
    ],
  },
  {
    version: 90,
    statements: [
      `CREATE TABLE IF NOT EXISTS wholesale_invoices (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT REFERENCES branches(id),
        client_id TEXT NOT NULL,
        number TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'sale' CHECK (kind IN ('sale', 'credit_note')),
        status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'cancelled', 'voided')),
        bdate TEXT NOT NULL,
        wholesale_customer_id TEXT REFERENCES wholesale_customers(id),
        customer_name TEXT,
        customer_phone TEXT,
        customer_gstin TEXT,
        place_state TEXT,
        intra BOOLEAN NOT NULL DEFAULT TRUE,
        billing_address TEXT,
        shipping_address TEXT,
        contact_person TEXT,
        subtotal_minor BIGINT NOT NULL DEFAULT 0,
        line_discount_minor BIGINT NOT NULL DEFAULT 0,
        bill_discount_minor BIGINT NOT NULL DEFAULT 0,
        discount_minor BIGINT NOT NULL DEFAULT 0,
        taxable_minor BIGINT NOT NULL DEFAULT 0,
        cgst_minor BIGINT NOT NULL DEFAULT 0,
        sgst_minor BIGINT NOT NULL DEFAULT 0,
        igst_minor BIGINT NOT NULL DEFAULT 0,
        round_off_minor BIGINT NOT NULL DEFAULT 0,
        total_minor BIGINT NOT NULL DEFAULT 0,
        cogs_minor BIGINT NOT NULL DEFAULT 0,
        profit_minor BIGINT NOT NULL DEFAULT 0,
        paid_minor BIGINT NOT NULL DEFAULT 0,
        balance_minor BIGINT NOT NULL DEFAULT 0,
        payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('paid', 'partial', 'unpaid')),
        payment_terms TEXT,
        linked_invoice_id TEXT REFERENCES wholesale_invoices(id),
        refund_amount_minor BIGINT NOT NULL DEFAULT 0,
        refund_mode TEXT,
        refund_reference TEXT,
        void_reason TEXT,
        voided_by TEXT REFERENCES users(id),
        voided_at TIMESTAMPTZ,
        share_token TEXT NOT NULL,
        whatsapp_send_count INTEGER NOT NULL DEFAULT 0,
        whatsapp_last_sent_at TIMESTAMPTZ,
        whatsapp_last_sent_to TEXT,
        whatsapp_last_language TEXT,
        whatsapp_last_sent_by TEXT REFERENCES users(id),
        profile_snapshot JSONB DEFAULT NULL,
        calc JSONB NOT NULL DEFAULT '{}'::jsonb,
        custom JSONB NOT NULL DEFAULT '{}'::jsonb,
        note TEXT,
        location TEXT NOT NULL DEFAULT 'MAIN',
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS wholesale_invoices_client_uq ON wholesale_invoices (tenant_id, client_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS wholesale_invoices_number_uq ON wholesale_invoices (tenant_id, number)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS wholesale_invoices_token_uq ON wholesale_invoices (tenant_id, share_token)`,
      `CREATE INDEX IF NOT EXISTS wholesale_invoices_date_idx ON wholesale_invoices (tenant_id, bdate)`,
      `CREATE INDEX IF NOT EXISTS wholesale_invoices_cust_idx ON wholesale_invoices (tenant_id, wholesale_customer_id)`,
      `CREATE INDEX IF NOT EXISTS wholesale_invoices_status_idx ON wholesale_invoices (tenant_id, status, kind)`,
      `CREATE TABLE IF NOT EXISTS wholesale_invoice_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT REFERENCES branches(id),
        wholesale_invoice_id TEXT NOT NULL REFERENCES wholesale_invoices(id),
        pos INTEGER NOT NULL,
        item_id TEXT REFERENCES items(id),
        name TEXT NOT NULL,
        hsn TEXT,
        unit TEXT,
        qty_milli BIGINT NOT NULL,
        cost_minor BIGINT NOT NULL DEFAULT 0,
        price_minor BIGINT NOT NULL,
        discount_minor BIGINT NOT NULL DEFAULT 0,
        tax_rate_bp INTEGER NOT NULL DEFAULT 0,
        inclusive BOOLEAN NOT NULL DEFAULT FALSE,
        taxable_minor BIGINT NOT NULL DEFAULT 0,
        cgst_minor BIGINT NOT NULL DEFAULT 0,
        sgst_minor BIGINT NOT NULL DEFAULT 0,
        igst_minor BIGINT NOT NULL DEFAULT 0,
        total_minor BIGINT NOT NULL DEFAULT 0,
        profit_minor BIGINT NOT NULL DEFAULT 0,
        orig_line_id TEXT,
        reason TEXT,
        restock BOOLEAN NOT NULL DEFAULT TRUE
      )`,
      `CREATE INDEX IF NOT EXISTS wholesale_invoice_lines_inv_idx ON wholesale_invoice_lines (wholesale_invoice_id)`,
      `CREATE INDEX IF NOT EXISTS wholesale_invoice_lines_item_idx ON wholesale_invoice_lines (tenant_id, item_id)`,
      `CREATE TABLE IF NOT EXISTS wholesale_payments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT REFERENCES branches(id),
        wholesale_invoice_id TEXT REFERENCES wholesale_invoices(id),
        wholesale_customer_id TEXT REFERENCES wholesale_customers(id),
        payment_number TEXT,
        kind TEXT NOT NULL DEFAULT 'receipt' CHECK (kind IN ('receipt', 'refund')),
        method TEXT NOT NULL CHECK (method IN ('cash', 'upi', 'cheque', 'bank', 'card')),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        reference TEXT,
        note TEXT,
        is_initial BOOLEAN NOT NULL DEFAULT FALSE,
        bdate TEXT NOT NULL,
        payment_date TIMESTAMPTZ NOT NULL DEFAULT now(),
        status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
        reversed_by TEXT REFERENCES users(id),
        reversed_at TIMESTAMPTZ,
        reversal_reason TEXT,
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS wholesale_payments_inv_idx ON wholesale_payments (wholesale_invoice_id)`,
      `CREATE INDEX IF NOT EXISTS wholesale_payments_cust_idx ON wholesale_payments (tenant_id, wholesale_customer_id)`,
      `CREATE INDEX IF NOT EXISTS wholesale_payments_date_idx ON wholesale_payments (tenant_id, bdate)`,
      // Migrate any previously recorded wholesale rows out of retail invoices/payments into dedicated wholesale tables
      `INSERT INTO wholesale_invoices (
        id, tenant_id, branch_id, client_id, number, kind, status, bdate,
        wholesale_customer_id, customer_name, customer_phone, customer_gstin, place_state, intra,
        billing_address, shipping_address, contact_person,
        subtotal_minor, discount_minor, bill_discount_minor, line_discount_minor,
        taxable_minor, cgst_minor, sgst_minor, igst_minor, round_off_minor, total_minor,
        paid_minor, balance_minor, payment_status, payment_terms,
        linked_invoice_id, refund_amount_minor, refund_mode, refund_reference,
        void_reason, voided_by, voided_at, share_token,
        whatsapp_send_count, whatsapp_last_sent_at, whatsapp_last_sent_to, whatsapp_last_language, whatsapp_last_sent_by,
        profile_snapshot, calc, custom, note, location, created_by, created_at
      )
      SELECT
        i.id, i.tenant_id, i.branch_id, i.client_id, i.number, i.kind, i.status, i.bdate,
        CASE WHEN i.wholesale_customer_id IS NOT NULL THEN i.wholesale_customer_id
             WHEN i.party_id IN (SELECT id FROM wholesale_customers) THEN i.party_id
             ELSE NULL END,
        i.customer_name, i.customer_phone, i.customer_gstin, i.place_state, COALESCE(i.intra, TRUE),
        COALESCE(i.custom->>'billingAddress', NULL),
        COALESCE(i.custom->>'shippingAddress', i.custom->>'billingAddress', NULL),
        COALESCE(i.custom->>'contactPerson', NULL),
        COALESCE(i.subtotal_minor, 0), COALESCE(i.discount_minor, 0), COALESCE(i.discount_minor, 0), 0,
        COALESCE(i.taxable_minor, 0), COALESCE(i.cgst_minor, 0), COALESCE(i.sgst_minor, 0), COALESCE(i.igst_minor, 0),
        COALESCE(i.round_off_minor, 0), COALESCE(i.total_minor, 0),
        COALESCE(i.paid_minor, 0), COALESCE(i.balance_minor, 0),
        CASE WHEN COALESCE(i.balance_minor, 0) = 0 THEN 'paid'
             WHEN COALESCE(i.paid_minor, 0) > 0 THEN 'partial'
             ELSE 'unpaid' END,
        COALESCE(i.custom->>'paymentTerms', 'Due on Receipt'),
        NULL,
        COALESCE(i.refund_amount_minor, 0), i.refund_mode, i.refund_reference,
        i.void_reason, i.voided_by, i.voided_at, i.share_token,
        COALESCE(i.whatsapp_send_count, 0), i.whatsapp_last_sent_at, i.whatsapp_last_sent_to, i.whatsapp_last_language, i.whatsapp_last_sent_by,
        i.profile_snapshot, COALESCE(i.calc, '{}'::jsonb), COALESCE(i.custom, '{}'::jsonb), i.note,
        COALESCE(i.location, 'MAIN'), i.created_by, COALESCE(i.created_at, now())
      FROM invoices i
      WHERE i.invoice_type = 'wholesale' OR i.number LIKE 'WH-%' OR i.counter = 'WHOLESALE'
      ON CONFLICT (id) DO NOTHING`,
      `UPDATE wholesale_invoices wi
       SET linked_invoice_id = i.linked_invoice_id
       FROM invoices i
       WHERE wi.id = i.id AND i.linked_invoice_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM wholesale_invoices wi2 WHERE wi2.id = i.linked_invoice_id)`,
      `INSERT INTO wholesale_invoice_lines (
        id, tenant_id, branch_id, wholesale_invoice_id, pos, item_id, name, hsn, unit,
        qty_milli, cost_minor, price_minor, discount_minor, tax_rate_bp, inclusive,
        taxable_minor, cgst_minor, sgst_minor, igst_minor, total_minor, profit_minor,
        orig_line_id, reason, restock
      )
      SELECT
        il.id, il.tenant_id, il.branch_id, il.invoice_id, il.pos, il.item_id, il.name, il.hsn, il.unit,
        il.qty_milli, COALESCE(it.cost_minor, 0), il.price_minor, COALESCE(il.discount_minor, 0),
        COALESCE(il.tax_rate_bp, 0), COALESCE(il.inclusive, FALSE),
        COALESCE(il.taxable_minor, 0), COALESCE(il.cgst_minor, 0), COALESCE(il.sgst_minor, 0), COALESCE(il.igst_minor, 0),
        COALESCE(il.total_minor, 0),
        COALESCE(il.total_minor, 0) - ROUND((il.qty_milli::numeric * COALESCE(it.cost_minor, 0)::numeric) / 1000.0)::bigint,
        il.orig_line_id, il.reason, COALESCE(il.restock, TRUE)
      FROM invoice_lines il
      JOIN wholesale_invoices wi ON wi.id = il.invoice_id
      LEFT JOIN items it ON it.id = il.item_id AND it.tenant_id = il.tenant_id
      ON CONFLICT (id) DO NOTHING`,
      `UPDATE wholesale_invoices wi
       SET cogs_minor = COALESCE(agg.cogs, 0),
           profit_minor = wi.total_minor - COALESCE(agg.cogs, 0),
           line_discount_minor = COALESCE(agg.line_disc, 0)
       FROM (
         SELECT wholesale_invoice_id,
                SUM(ROUND((qty_milli::numeric * cost_minor::numeric) / 1000.0)::bigint)::bigint AS cogs,
                SUM(discount_minor)::bigint AS line_disc
         FROM wholesale_invoice_lines
         GROUP BY wholesale_invoice_id
       ) agg
       WHERE wi.id = agg.wholesale_invoice_id AND wi.cogs_minor = 0`,
      `INSERT INTO wholesale_payments (
        id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
        payment_number, kind, method, amount_minor, reference, note, is_initial,
        bdate, payment_date, status, reversed_by, reversed_at, reversal_reason, created_by, created_at
      )
      SELECT
        p.id, p.tenant_id, p.branch_id, p.invoice_id,
        COALESCE(p.wholesale_customer_id, wi.wholesale_customer_id),
        p.payment_number,
        CASE WHEN COALESCE(p.kind, 'receipt') = 'refund' THEN 'refund' ELSE 'receipt' END,
        CASE WHEN LOWER(COALESCE(p.method, p.mode, 'cash')) IN ('cash', 'upi', 'cheque', 'bank', 'card')
             THEN LOWER(COALESCE(p.method, p.mode, 'cash'))
             ELSE 'bank' END,
        p.amount_minor,
        COALESCE(p.reference, p.reference_no),
        p.note,
        TRUE,
        COALESCE(p.bdate, wi.bdate),
        COALESCE(p.payment_date, p.created_at, now()),
        CASE WHEN p.status = 'reversed' THEN 'reversed' ELSE 'posted' END,
        p.reversed_by, p.reversed_at, p.reversal_reason, p.created_by, COALESCE(p.created_at, now())
      FROM payments p
      JOIN wholesale_invoices wi ON wi.id = p.invoice_id
      ON CONFLICT (id) DO NOTHING`,
      // Remove migrated wholesale rows from retail tables while keeping shared stock_moves untouched
      `DO $$
      DECLARE
        migrated_ids TEXT[];
      BEGIN
        SELECT COALESCE(array_agg(id), ARRAY[]::TEXT[]) INTO migrated_ids FROM wholesale_invoices;
        IF array_length(migrated_ids, 1) > 0 THEN
          UPDATE stock_moves SET ref_type = 'wholesale_invoice' WHERE ref_id = ANY(migrated_ids) AND ref_type = 'invoice';
          UPDATE messages SET invoice_id = NULL WHERE invoice_id = ANY(migrated_ids);
          UPDATE sms_logs SET invoice_id = NULL WHERE invoice_id = ANY(migrated_ids);
          UPDATE payment_attempts SET invoice_id = NULL WHERE invoice_id = ANY(migrated_ids);
          UPDATE day_closing_adjustments SET invoice_id = NULL WHERE invoice_id = ANY(migrated_ids);
          DELETE FROM payment_allocations WHERE invoice_id = ANY(migrated_ids) OR payment_id IN (SELECT id FROM payments WHERE invoice_id = ANY(migrated_ids));
          DELETE FROM credit_allocations WHERE invoice_id = ANY(migrated_ids) OR credit_note_id = ANY(migrated_ids);
          DELETE FROM supplier_payment_allocations WHERE payment_id IN (SELECT id FROM payments WHERE invoice_id = ANY(migrated_ids));
          DELETE FROM refund_transactions WHERE credit_note_id = ANY(migrated_ids) OR orig_invoice_id = ANY(migrated_ids);
          DELETE FROM store_credits WHERE credit_note_id = ANY(migrated_ids);
          DELETE FROM payments WHERE invoice_id = ANY(migrated_ids);
          DELETE FROM invoice_lines WHERE invoice_id = ANY(migrated_ids);
          UPDATE invoices SET linked_invoice_id = NULL WHERE linked_invoice_id = ANY(migrated_ids);
          DELETE FROM invoices WHERE id = ANY(migrated_ids);
        END IF;
      END $$`,
    ],
  },
  {
    version: 91,
    statements: [
      `CREATE TABLE IF NOT EXISTS damaged_stock (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT REFERENCES branches(id),
        damage_number TEXT NOT NULL,
        damage_date DATE NOT NULL DEFAULT CURRENT_DATE,
        item_id TEXT NOT NULL REFERENCES items(id),
        item_name TEXT,
        category TEXT,
        sku TEXT,
        barcode TEXT,
        qty_milli BIGINT NOT NULL,
        unit TEXT NOT NULL DEFAULT 'pcs',
        cost_price_minor BIGINT NOT NULL DEFAULT 0,
        selling_price_minor BIGINT NOT NULL DEFAULT 0,
        roll_no TEXT,
        batch_no TEXT,
        size TEXT,
        colour TEXT,
        design TEXT,
        fabric_type TEXT,
        damage_reason TEXT NOT NULL,
        custom_reason TEXT,
        notes TEXT,
        photo_url TEXT,
        status TEXT NOT NULL DEFAULT 'DAMAGED' CHECK (status IN ('DAMAGED', 'DEFECTIVE', 'RETURN_PENDING', 'SENT_TO_SUPPLIER', 'REPLACEMENT_PENDING', 'SCRAPPED', 'RESOLVED')),
        classification TEXT NOT NULL DEFAULT 'DAMAGED' CHECK (classification IN ('DAMAGED', 'DEFECTIVE')),
        supplier_id TEXT REFERENCES parties(id),
        purchase_id TEXT REFERENCES purchases(id),
        reported_by TEXT NOT NULL REFERENCES users(id),
        resolution_notes TEXT,
        resolved_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `ALTER TABLE damaged_stock ADD COLUMN IF NOT EXISTS item_name TEXT`,
      `ALTER TABLE damaged_stock ADD COLUMN IF NOT EXISTS category TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_damaged_stock_tenant ON damaged_stock (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_damaged_stock_item ON damaged_stock (tenant_id, item_id)`,
      `CREATE INDEX IF NOT EXISTS idx_damaged_stock_supplier ON damaged_stock (tenant_id, supplier_id)`,
      `CREATE INDEX IF NOT EXISTS idx_damaged_stock_status ON damaged_stock (tenant_id, status)`,
      `CREATE TABLE IF NOT EXISTS supplier_returns (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT REFERENCES branches(id),
        return_number TEXT NOT NULL,
        return_date DATE NOT NULL DEFAULT CURRENT_DATE,
        supplier_id TEXT NOT NULL REFERENCES parties(id),
        purchase_id TEXT REFERENCES purchases(id),
        return_type TEXT NOT NULL DEFAULT 'REPLACEMENT' CHECK (return_type IN ('REPLACEMENT', 'REFUND', 'CREDIT_NOTE', 'SCRAP')),
        status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'READY_TO_DISPATCH', 'SENT_TO_SUPPLIER', 'PARTIALLY_REPLACED', 'FULLY_REPLACED', 'REFUND_PENDING', 'CREDIT_NOTE_RECEIVED', 'CLOSED', 'REJECTED')),
        dispatch_ref TEXT,
        dispatch_date DATE,
        total_items INTEGER NOT NULL DEFAULT 0,
        total_qty_milli BIGINT NOT NULL DEFAULT 0,
        notes TEXT,
        created_by TEXT NOT NULL REFERENCES users(id),
        approved_by TEXT REFERENCES users(id),
        approved_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `ALTER TABLE supplier_returns ADD COLUMN IF NOT EXISTS total_items INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE supplier_returns ADD COLUMN IF NOT EXISTS total_qty_milli BIGINT NOT NULL DEFAULT 0`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_returns_tenant ON supplier_returns (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_returns_supplier ON supplier_returns (tenant_id, supplier_id)`,
      `CREATE TABLE IF NOT EXISTS supplier_return_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        return_id TEXT NOT NULL REFERENCES supplier_returns(id) ON DELETE CASCADE,
        damaged_stock_id TEXT REFERENCES damaged_stock(id),
        item_id TEXT NOT NULL REFERENCES items(id),
        item_name TEXT NOT NULL,
        sku TEXT,
        barcode TEXT,
        qty_milli BIGINT NOT NULL,
        unit TEXT NOT NULL DEFAULT 'pcs',
        unit_cost_minor BIGINT NOT NULL DEFAULT 0,
        roll_no TEXT,
        batch_no TEXT,
        size TEXT,
        colour TEXT,
        design TEXT,
        fabric_type TEXT,
        return_reason TEXT NOT NULL,
        replaced_qty_milli BIGINT NOT NULL DEFAULT 0,
        pending_qty_milli BIGINT NOT NULL,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_return_lines_return ON supplier_return_lines (return_id)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_return_lines_item ON supplier_return_lines (tenant_id, item_id)`,
      `CREATE TABLE IF NOT EXISTS supplier_replacements (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT REFERENCES branches(id),
        replacement_number TEXT NOT NULL,
        return_id TEXT NOT NULL REFERENCES supplier_returns(id),
        return_line_id TEXT NOT NULL REFERENCES supplier_return_lines(id),
        supplier_id TEXT NOT NULL REFERENCES parties(id),
        challan_no TEXT,
        received_date DATE NOT NULL DEFAULT CURRENT_DATE,
        original_item_id TEXT NOT NULL REFERENCES items(id),
        replacement_item_id TEXT NOT NULL REFERENCES items(id),
        qty_milli BIGINT NOT NULL,
        unit TEXT NOT NULL DEFAULT 'pcs',
        condition TEXT NOT NULL DEFAULT 'GOOD' CHECK (condition IN ('GOOD', 'DAMAGED', 'DEFECTIVE', 'SHORT_RECEIVED', 'WRONG_PRODUCT')),
        batch_no TEXT,
        roll_no TEXT,
        size TEXT,
        colour TEXT,
        design TEXT,
        fabric_type TEXT,
        notes TEXT,
        received_by TEXT NOT NULL REFERENCES users(id),
        delivered_qty_milli BIGINT,
        claimed_qty_milli BIGINT,
        extra_qty_milli BIGINT NOT NULL DEFAULT 0,
        extra_classification TEXT NOT NULL DEFAULT 'NONE' CHECK (extra_classification IN ('NONE', 'FREE_REPLACEMENT', 'CLAIM_ADJUSTMENT', 'PAID_PURCHASE', 'UNVERIFIED')),
        extra_condition TEXT NOT NULL DEFAULT 'GOOD' CHECK (extra_condition IN ('GOOD', 'DAMAGED', 'DEFECTIVE', 'PENDING_INSPECTION')),
        extra_saleable_qty_milli BIGINT NOT NULL DEFAULT 0,
        extra_damaged_qty_milli BIGINT NOT NULL DEFAULT 0,
        extra_unverified_qty_milli BIGINT NOT NULL DEFAULT 0,
        original_damaged_qty_milli BIGINT NOT NULL DEFAULT 0,
        total_saleable_qty_milli BIGINT NOT NULL DEFAULT 0,
        total_damaged_qty_milli BIGINT NOT NULL DEFAULT 0,
        adjusted_return_id TEXT REFERENCES supplier_returns(id),
        adjusted_return_line_id TEXT REFERENCES supplier_return_lines(id),
        purchase_id TEXT REFERENCES purchases(id),
        extra_cost_minor BIGINT NOT NULL DEFAULT 0,
        extra_tax_rate_bp INT NOT NULL DEFAULT 0,
        supplier_invoice_no TEXT,
        supplier_invoice_date TEXT,
        supplier_confirmation_status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (supplier_confirmation_status IN ('CONFIRMED', 'PENDING_CONFIRMATION', 'RESOLVED')),
        supplier_confirmation_notes TEXT,
        approved_by TEXT REFERENCES users(id),
        approved_at TIMESTAMPTZ,
        idempotency_key TEXT,
        reconciled_qty_milli BIGINT NOT NULL DEFAULT 0,
        import_batch_id TEXT,
        reconciled_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_replacements_tenant ON supplier_replacements (tenant_id, branch_id)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_replacements_return ON supplier_replacements (return_id)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_replacements_idemp ON supplier_replacements (tenant_id, idempotency_key)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_replacements_extra_cls ON supplier_replacements (tenant_id, extra_classification)`,
      `CREATE INDEX IF NOT EXISTS idx_supplier_replacements_invoice ON supplier_replacements (tenant_id, UPPER(TRIM(supplier_invoice_no)))`,
      `CREATE TABLE IF NOT EXISTS supplier_replacement_classifications (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        branch_id TEXT REFERENCES branches(id),
        replacement_id TEXT NOT NULL REFERENCES supplier_replacements(id),
        previous_classification TEXT,
        new_classification TEXT NOT NULL,
        reason TEXT NOT NULL,
        notes TEXT,
        changed_by TEXT NOT NULL REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sup_rep_class_rep ON supplier_replacement_classifications (tenant_id, replacement_id)`,
      `ALTER TABLE wholesale_invoice_lines ADD COLUMN IF NOT EXISTS item_condition TEXT`,
    ],
  },
  {
    version: 92,
    statements: [
      `UPDATE subscription_plans
       SET features = COALESCE(features, '{}'::jsonb) || '{"barcode_management": true}'::jsonb
       WHERE upper(code) IN ('STANDARD', 'PRO', 'PREMIUM')`,
    ],
  },
  {
    version: 93,
    statements: [
      `ALTER TABLE purchases ALTER COLUMN supplier_id DROP NOT NULL`,
    ],
  },
  {
    version: 94,
    statements: [
      `CREATE TABLE IF NOT EXISTS platform_feature_prices (
        feature_key TEXT PRIMARY KEY,
        monthly_price_inr INTEGER NOT NULL CHECK (monthly_price_inr >= 0),
        updated_by TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
    ],
  },
  {
    version: 95,
    statements: [
      `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS addon_requests JSONB NOT NULL DEFAULT '[]'::jsonb`,
    ],
  },
  {
    version: 96,
    statements: [
      `ALTER TABLE platform_payment_orders ADD COLUMN IF NOT EXISTS pro_store_option INTEGER`,
      `ALTER TABLE platform_payment_orders ADD COLUMN IF NOT EXISTS failure_reason TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_orders_gw_order_uq ON platform_payment_orders (gateway_order_id) WHERE gateway_order_id IS NOT NULL`,
    ],
  },
  {
    version: 97,
    statements: [
      `CREATE TABLE IF NOT EXISTS subscription_addon_requests (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL,
        feature_key TEXT NOT NULL,
        feature_label TEXT NOT NULL,
        billing_cycle TEXT NOT NULL DEFAULT 'monthly',
        amount_minor INTEGER NOT NULL DEFAULT 0,
        payment_status TEXT NOT NULL DEFAULT 'pending',
        payment_ref TEXT,
        notes TEXT,
        requested_by TEXT,
        requested_by_name TEXT,
        requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
        decided_by TEXT,
        decided_by_name TEXT,
        decided_at TIMESTAMPTZ,
        rejection_reason TEXT,
        start_date TIMESTAMPTZ,
        expiry_date TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `ALTER TABLE subscription_addon_requests ADD COLUMN IF NOT EXISTS start_date TIMESTAMPTZ`,
      `ALTER TABLE subscription_addon_requests ADD COLUMN IF NOT EXISTS expiry_date TIMESTAMPTZ`,
      `ALTER TABLE subscription_addon_requests ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'pending'`,
      `ALTER TABLE subscription_addon_requests DROP CONSTRAINT IF EXISTS subscription_addon_requests_billing_cycle_check`,
      `ALTER TABLE subscription_addon_requests ADD CONSTRAINT subscription_addon_requests_billing_cycle_check CHECK (billing_cycle IN ('monthly', 'yearly', 'custom'))`,
      `CREATE INDEX IF NOT EXISTS idx_sub_addon_req_tenant_feat ON subscription_addon_requests (tenant_id, feature_key, status)`,
    ],
  },
];

/**
 * Per-tenant custom migrations that run ONLY on the matching tenant's isolated Neon database.
 * Use version numbers >= 10000 so they never collide with shared MIGRATIONS.
 *
 * Example:
 * export const TENANT_CUSTOM_MIGRATIONS: Record<string, Migration[]> = {
 *   't_customer_1': [
 *     {
 *       version: 10001,
 *       statements: ['ALTER TABLE items ADD COLUMN IF NOT EXISTS roll_number TEXT'],
 *     },
 *   ],
 * };
 */
export const TENANT_CUSTOM_MIGRATIONS: Record<string, Migration[]> = {};
