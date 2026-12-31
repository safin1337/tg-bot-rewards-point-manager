PRAGMA defer_foreign_keys = ON;
PRAGMA legacy_alter_table = ON;

ALTER TABLE customers RENAME TO customers_before_email;

CREATE TABLE customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  whatsapp_number TEXT UNIQUE
    CHECK (
      whatsapp_number IS NULL
      OR (
        length(whatsapp_number) BETWEEN 8 AND 16
        AND substr(whatsapp_number, 1, 1) = '+'
        AND length(substr(whatsapp_number, 2)) BETWEEN 7 AND 15
        AND substr(whatsapp_number, 2) NOT GLOB '*[^0-9]*'
      )
    ),
  phone_last4 TEXT
    CHECK (
      phone_last4 IS NULL
      OR (length(phone_last4) = 4 AND phone_last4 NOT GLOB '*[^0-9]*')
    ),
  phone_last5 TEXT
    CHECK (
      phone_last5 IS NULL
      OR (length(phone_last5) = 5 AND phone_last5 NOT GLOB '*[^0-9]*')
    ),
  whatsapp_username TEXT COLLATE NOCASE UNIQUE
    CHECK (
      whatsapp_username IS NULL
      OR (
        length(whatsapp_username) BETWEEN 1 AND 64
        AND whatsapp_username NOT GLOB '*[^A-Za-z0-9_.]*'
        AND substr(whatsapp_username, 1, 1) != '.'
        AND substr(whatsapp_username, -1, 1) != '.'
        AND instr(whatsapp_username, '..') = 0
      )
    ),
  telegram_username TEXT COLLATE NOCASE UNIQUE
    CHECK (
      telegram_username IS NULL
      OR (
        length(telegram_username) BETWEEN 1 AND 64
        AND telegram_username NOT GLOB '*[^A-Za-z0-9_]*'
      )
    ),
  point_balance_units INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(point_balance_units) = 'integer' AND point_balance_units >= 0),
  rounded_reward_bdt INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(rounded_reward_bdt) = 'integer' AND rounded_reward_bdt >= 0),
  creation_telegram_update_id INTEGER UNIQUE,
  latest_mutation_telegram_update_id INTEGER
    CHECK (
      latest_mutation_telegram_update_id IS NULL
      OR (
        typeof(latest_mutation_telegram_update_id) = 'integer'
        AND latest_mutation_telegram_update_id >= 0
      )
    ),
  created_at_utc TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  is_test INTEGER NOT NULL DEFAULT 0 CHECK (typeof(is_test) = 'integer' AND is_test IN (0,1)),
  web_identity TEXT UNIQUE CHECK (web_identity IS NULL OR length(web_identity) = 36),
  email TEXT COLLATE NOCASE UNIQUE CHECK(email IS NULL OR (length(email) BETWEEN 5 AND 254 AND email=lower(trim(email)) AND email LIKE '_%@_%._%')),
  CHECK (
    (
      whatsapp_number IS NULL
      AND phone_last4 IS NULL
      AND phone_last5 IS NULL
    )
    OR (
      whatsapp_number IS NOT NULL
      AND phone_last4 = substr(whatsapp_number, -4)
      AND phone_last5 = substr(whatsapp_number, -5)
    )
  ),
  CHECK (
    whatsapp_number IS NOT NULL
    OR whatsapp_username IS NOT NULL
    OR telegram_username IS NOT NULL OR web_identity IS NOT NULL OR email IS NOT NULL
  )
);

INSERT INTO customers SELECT *, NULL FROM customers_before_email;
UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name='customers_before_email'),0))
WHERE name='customers';

ALTER TABLE transactions RENAME TO transactions_before_email;

CREATE TABLE transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('PURCHASE', 'MANUAL_ADD', 'REDEEM')),
  purchase_amount_bdt INTEGER,
  points_delta_units INTEGER NOT NULL CHECK (
    typeof(points_delta_units) = 'integer'
    AND (
      (transaction_type IN ('PURCHASE', 'MANUAL_ADD') AND points_delta_units > 0)
      OR (transaction_type = 'REDEEM' AND points_delta_units < 0)
    )
  ),
  balance_before_units INTEGER NOT NULL
    CHECK (typeof(balance_before_units) = 'integer' AND balance_before_units >= 0),
  balance_after_units INTEGER NOT NULL CHECK (
    typeof(balance_after_units) = 'integer'
    AND balance_after_units >= 0
    AND balance_after_units = balance_before_units + points_delta_units
  ),
  rounded_reward_before_bdt INTEGER NOT NULL
    CHECK (typeof(rounded_reward_before_bdt) = 'integer' AND rounded_reward_before_bdt >= 0),
  rounded_reward_after_bdt INTEGER NOT NULL
    CHECK (typeof(rounded_reward_after_bdt) = 'integer' AND rounded_reward_after_bdt >= 0),
  transaction_reward_rounded_bdt INTEGER NOT NULL
    CHECK (typeof(transaction_reward_rounded_bdt) = 'integer' AND transaction_reward_rounded_bdt >= 0),
  note TEXT CHECK (note IS NULL OR (length(note) BETWEEN 1 AND 500)),
  telegram_update_id INTEGER NOT NULL UNIQUE,
  created_at_utc TEXT NOT NULL,
  CHECK (
    (transaction_type = 'PURCHASE' AND purchase_amount_bdt IS NOT NULL
      AND typeof(purchase_amount_bdt) = 'integer' AND purchase_amount_bdt > 0)
    OR (transaction_type != 'PURCHASE' AND purchase_amount_bdt IS NULL)
  )
);

INSERT INTO transactions (
  id, customer_id, transaction_type, purchase_amount_bdt, points_delta_units,
  balance_before_units, balance_after_units, rounded_reward_before_bdt,
  rounded_reward_after_bdt, transaction_reward_rounded_bdt, note,
  telegram_update_id, created_at_utc
)
SELECT
  id, customer_id, transaction_type, purchase_amount_bdt, points_delta_units,
  balance_before_units, balance_after_units, rounded_reward_before_bdt,
  rounded_reward_after_bdt, transaction_reward_rounded_bdt, note,
  telegram_update_id, created_at_utc
FROM transactions_before_email;
UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name='transactions_before_email'),0))
WHERE name='transactions';
DROP TABLE transactions_before_email;
CREATE INDEX idx_transactions_customer ON transactions(customer_id);
CREATE INDEX idx_transactions_created_at ON transactions(created_at_utc DESC, id DESC);
CREATE INDEX idx_transactions_customer_newest
  ON transactions(customer_id, created_at_utc DESC, id DESC);

ALTER TABLE mutation_receipts RENAME TO mutation_receipts_before_email;

CREATE TABLE mutation_receipts (
  telegram_update_id INTEGER PRIMARY KEY CHECK (
    typeof(telegram_update_id) = 'integer' AND telegram_update_id >= 0
  ),
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  mutation_type TEXT NOT NULL CHECK (mutation_type IN ('PURCHASE', 'MANUAL_ADD', 'REDEEM')),
  status TEXT NOT NULL CHECK (status IN ('PROCESSING', 'COMPLETED')),
  points_delta_units INTEGER NOT NULL CHECK (
    typeof(points_delta_units) = 'integer'
    AND (
      (mutation_type IN ('PURCHASE', 'MANUAL_ADD') AND points_delta_units > 0)
      OR (mutation_type = 'REDEEM' AND points_delta_units < 0)
    )
  ),
  balance_before_units INTEGER NOT NULL CHECK (
    typeof(balance_before_units) = 'integer' AND balance_before_units >= 0
  ),
  balance_after_units INTEGER NOT NULL CHECK (
    typeof(balance_after_units) = 'integer'
    AND balance_after_units >= 0
    AND balance_after_units = balance_before_units + points_delta_units
  ),
  rounded_reward_before_bdt INTEGER NOT NULL CHECK (
    typeof(rounded_reward_before_bdt) = 'integer' AND rounded_reward_before_bdt >= 0
  ),
  rounded_reward_after_bdt INTEGER NOT NULL CHECK (
    typeof(rounded_reward_after_bdt) = 'integer' AND rounded_reward_after_bdt >= 0
  ),
  transaction_reward_rounded_bdt INTEGER NOT NULL CHECK (
    typeof(transaction_reward_rounded_bdt) = 'integer'
    AND transaction_reward_rounded_bdt >= 0
  ),
  completed_at_utc TEXT NOT NULL
);

INSERT INTO mutation_receipts (
  telegram_update_id, customer_id, mutation_type, status, points_delta_units,
  balance_before_units, balance_after_units, rounded_reward_before_bdt,
  rounded_reward_after_bdt, transaction_reward_rounded_bdt, completed_at_utc
)
SELECT
  telegram_update_id, customer_id, mutation_type, status, points_delta_units,
  balance_before_units, balance_after_units, rounded_reward_before_bdt,
  rounded_reward_after_bdt, transaction_reward_rounded_bdt, completed_at_utc
FROM mutation_receipts_before_email;
DROP TABLE mutation_receipts_before_email;
CREATE INDEX idx_mutation_receipts_customer
  ON mutation_receipts(customer_id, completed_at_utc DESC, telegram_update_id DESC);
CREATE INDEX idx_mutation_receipts_customer_completed
  ON mutation_receipts(
    customer_id,
    status,
    completed_at_utc DESC,
    telegram_update_id DESC
  );

ALTER TABLE leaderboard_aggregates RENAME TO leaderboard_aggregates_before_email;

CREATE TABLE leaderboard_aggregates (
  period_type TEXT NOT NULL,
  period_key TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation >= 0),
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  earned_point_units INTEGER NOT NULL CHECK (
    typeof(earned_point_units) = 'integer'
    AND earned_point_units > 0
    AND earned_point_units <= 9007199254740991
  ),
  first_qualifying_earning_at_utc TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  PRIMARY KEY (period_type, period_key, generation, customer_id),
  FOREIGN KEY (period_type, period_key)
    REFERENCES leaderboard_periods(period_type, period_key) ON DELETE CASCADE
);

INSERT INTO leaderboard_aggregates (
  period_type, period_key, generation, customer_id, earned_point_units,
  first_qualifying_earning_at_utc, updated_at_utc
)
SELECT
  period_type, period_key, generation, customer_id, earned_point_units,
  first_qualifying_earning_at_utc, updated_at_utc
FROM leaderboard_aggregates_before_email;
DROP TABLE leaderboard_aggregates_before_email;
CREATE INDEX idx_leaderboard_top10 ON leaderboard_aggregates(
  period_type,
  period_key,
  generation,
  earned_point_units DESC,
  first_qualifying_earning_at_utc ASC,
  customer_id ASC
);

ALTER TABLE conversation_states RENAME TO conversation_states_before_email;

CREATE TABLE conversation_states (
  administrator_telegram_id TEXT PRIMARY KEY,
  active_operation TEXT NOT NULL CHECK (
    active_operation IN (
      'PURCHASE', 'MANUAL_ADD', 'REDEEM', 'BALANCE', 'HISTORY',
      'ADD_CUSTOMER', 'MANAGE_CUSTOMER', 'MANAGE_TEST_ACCOUNT',
      'EXPORT', 'LEADERBOARD'
    )
  ),
  current_step TEXT NOT NULL,
  selection_mode TEXT CHECK (
    selection_mode IS NULL
    OR selection_mode IN (
      'PHONE_SUFFIX', 'PHONE_FULL', 'WHATSAPP_USERNAME', 'TELEGRAM_USERNAME', 'EMAIL'
    )
  ),
  selected_customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  search_query TEXT CHECK (
    search_query IS NULL OR length(search_query) BETWEEN 1 AND 64
  ),
  search_page INTEGER NOT NULL DEFAULT 0 CHECK (search_page >= 0),
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at_utc TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  expires_at_utc TEXT NOT NULL,
  operation_started_update_id INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(operation_started_update_id) = 'integer'
    AND operation_started_update_id >= 0
  )
);

INSERT INTO conversation_states (
  administrator_telegram_id, active_operation, current_step, selection_mode,
  selected_customer_id, search_query, search_page, payload_json,
  created_at_utc, updated_at_utc, expires_at_utc, operation_started_update_id
)
SELECT
  administrator_telegram_id, active_operation, current_step, selection_mode,
  selected_customer_id, search_query, search_page, payload_json,
  created_at_utc, updated_at_utc, expires_at_utc, operation_started_update_id
FROM conversation_states_before_email;

DROP TABLE conversation_states_before_email;
CREATE INDEX idx_conversation_states_expiry ON conversation_states(expires_at_utc);

ALTER TABLE customer_merge_receipts RENAME TO old_merges;
-- Durable redirects preserve creation idempotency after a customer is merged.
-- One row per absorbed customer; these are not reward mutation receipts.
CREATE TABLE customer_merge_receipts (
  token TEXT PRIMARY KEY CHECK (length(token) BETWEEN 6 AND 16),
  source_customer_id INTEGER NOT NULL UNIQUE CHECK (source_customer_id > 0),
  original_target_customer_id INTEGER NOT NULL CHECK (original_target_customer_id > 0),
  target_customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  source_creation_update_id INTEGER UNIQUE,
  telegram_update_id INTEGER NOT NULL UNIQUE CHECK (telegram_update_id >= 0),
  target_balance_units INTEGER NOT NULL CHECK (target_balance_units >= 0),
  source_balance_units INTEGER NOT NULL CHECK (source_balance_units >= 0),
  merged_balance_units INTEGER NOT NULL CHECK (
    typeof(merged_balance_units) = 'integer'
    AND merged_balance_units = target_balance_units + source_balance_units
    AND merged_balance_units <= 9007199254740991
  ),
  completed_at_utc TEXT NOT NULL,
  valid_guard INTEGER NOT NULL CHECK (valid_guard = 1),
  CHECK (source_customer_id != original_target_customer_id)
);

INSERT INTO customer_merge_receipts SELECT * FROM old_merges;
DROP TABLE old_merges;
CREATE INDEX idx_customer_merge_target ON customer_merge_receipts(target_customer_id);
ALTER TABLE reward_history RENAME TO prior_reward_history;
CREATE TABLE reward_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('PURCHASE', 'MANUAL_ADD', 'REDEEM', 'REVERSAL')),
  purchase_amount_bdt INTEGER,
  points_delta_units INTEGER NOT NULL CHECK (
    typeof(points_delta_units) = 'integer'
    AND (
      (transaction_type IN ('PURCHASE', 'MANUAL_ADD') AND points_delta_units > 0)
      OR (transaction_type IN ('REDEEM','REVERSAL') AND points_delta_units < 0)
    )
  ),
  balance_before_units INTEGER NOT NULL
    CHECK (typeof(balance_before_units) = 'integer' AND balance_before_units >= 0),
  balance_after_units INTEGER NOT NULL CHECK (
    typeof(balance_after_units) = 'integer'
    AND balance_after_units >= 0
    AND balance_after_units = balance_before_units + points_delta_units
  ),
  rounded_reward_before_bdt INTEGER NOT NULL
    CHECK (typeof(rounded_reward_before_bdt) = 'integer' AND rounded_reward_before_bdt >= 0),
  rounded_reward_after_bdt INTEGER NOT NULL
    CHECK (typeof(rounded_reward_after_bdt) = 'integer' AND rounded_reward_after_bdt >= 0),
  transaction_reward_rounded_bdt INTEGER NOT NULL
    CHECK (typeof(transaction_reward_rounded_bdt) = 'integer' AND transaction_reward_rounded_bdt >= 0),
  note TEXT CHECK (note IS NULL OR (length(note) BETWEEN 1 AND 500)),
  telegram_update_id INTEGER UNIQUE,
  created_at_utc TEXT NOT NULL,
  client TEXT, order_id TEXT, transaction_id TEXT UNIQUE,
  UNIQUE(client, order_id, transaction_type),
  CHECK (
    (transaction_type = 'PURCHASE' AND purchase_amount_bdt IS NOT NULL
      AND typeof(purchase_amount_bdt) = 'integer' AND purchase_amount_bdt > 0)
    OR (transaction_type != 'PURCHASE' AND purchase_amount_bdt IS NULL)
  )
);
INSERT INTO reward_history SELECT * FROM prior_reward_history;
UPDATE sqlite_sequence SET seq=MAX(seq,COALESCE((SELECT seq FROM sqlite_sequence WHERE name='prior_reward_history'),0)) WHERE name='reward_history';
DROP TABLE prior_reward_history;
CREATE INDEX reward_history_page ON reward_history(customer_id, id DESC);

ALTER TABLE reward_links RENAME TO prior_reward_links;
CREATE TABLE reward_links (
  client TEXT NOT NULL, subject TEXT NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  PRIMARY KEY(client,subject), UNIQUE(client,customer_id)
);
INSERT INTO reward_links SELECT * FROM prior_reward_links;
DROP TABLE prior_reward_links;
CREATE INDEX reward_links_customer ON reward_links(customer_id);

ALTER TABLE reward_codes RENAME TO prior_reward_codes;
CREATE TABLE reward_codes (
  digest TEXT PRIMARY KEY, client TEXT NOT NULL, subject TEXT NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL, UNIQUE(client,customer_id)
);
INSERT INTO reward_codes SELECT * FROM prior_reward_codes;
DROP TABLE prior_reward_codes;


ALTER TABLE reward_holds RENAME TO prior_reward_holds;
CREATE TABLE reward_holds (
  client TEXT NOT NULL, order_id TEXT NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  units INTEGER NOT NULL CHECK(units > 0), expires INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('reserved','confirmed','released')),
  PRIMARY KEY(client,order_id)
);
INSERT INTO reward_holds SELECT * FROM prior_reward_holds;
DROP TABLE prior_reward_holds;
CREATE INDEX active_holds ON reward_holds(customer_id,status,expires);

ALTER TABLE customer_split_receipts RENAME TO prior_customer_split_receipts;
CREATE TABLE customer_split_receipts (
  token TEXT PRIMARY KEY CHECK (length(token) BETWEEN 6 AND 16),
  customer_id INTEGER NOT NULL CHECK (customer_id > 0),
  telegram_update_id INTEGER NOT NULL UNIQUE CHECK (
    typeof(telegram_update_id) = 'integer' AND telegram_update_id >= 0
  ),
  erased_point_units INTEGER NOT NULL CHECK (
    typeof(erased_point_units) = 'integer' AND erased_point_units >= 0
    AND erased_point_units <= 9007199254740991
  ),
  account_count INTEGER NOT NULL CHECK (account_count IN (2, 3, 4)),
  completed_at_utc TEXT NOT NULL,
  valid_guard INTEGER NOT NULL CHECK (valid_guard = 1)
);
INSERT INTO customer_split_receipts SELECT * FROM prior_customer_split_receipts;
DROP TABLE prior_customer_split_receipts;


DROP TABLE customers_before_email;
CREATE INDEX idx_customers_is_test ON customers(is_test, id);

CREATE INDEX idx_customers_phone_last4 ON customers(phone_last4, id);
CREATE INDEX idx_customers_phone_last5 ON customers(phone_last5, id);
CREATE INDEX idx_customers_whatsapp_username
  ON customers(whatsapp_username COLLATE NOCASE, id);
CREATE INDEX idx_customers_telegram_username
  ON customers(telegram_username COLLATE NOCASE, id);
CREATE INDEX idx_customers_created_at ON customers(created_at_utc DESC, id DESC);

PRAGMA legacy_alter_table = OFF;

CREATE TABLE _api_foreign_key_guard (
  violation_count INTEGER NOT NULL CHECK (violation_count = 0)
);

INSERT INTO _api_foreign_key_guard (violation_count)
SELECT COUNT(*) FROM pragma_foreign_key_check;

DROP TABLE _api_foreign_key_guard;
