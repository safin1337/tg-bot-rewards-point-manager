CREATE TABLE api_policy (
 id INTEGER PRIMARY KEY CHECK(id=1),
 enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),
 revision INTEGER NOT NULL DEFAULT 0
);
INSERT INTO api_policy(id,enabled) VALUES(1,1);

CREATE TABLE api_users (
 owner TEXT PRIMARY KEY,
 username TEXT,
 binding TEXT UNIQUE NOT NULL,
 client TEXT NOT NULL,
 digest TEXT UNIQUE,
 sealed TEXT,
 suffix TEXT,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)),
 suspended INTEGER NOT NULL DEFAULT 0 CHECK(suspended IN(0,1)),
 receipts INTEGER NOT NULL DEFAULT 1 CHECK(receipts IN(0,1)),
 ips TEXT NOT NULL DEFAULT '[]' CHECK(json_array_length(ips)<=3),
 scopes TEXT NOT NULL,
 quota INTEGER NOT NULL DEFAULT 120 CHECK(quota BETWEEN 1 AND 1200),
 revision INTEGER NOT NULL DEFAULT 0,
 created TEXT NOT NULL,
 last_used TEXT,
 CHECK(enabled=0 OR digest IS NOT NULL)
);
CREATE TABLE api_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, username TEXT,
 action TEXT NOT NULL, status INTEGER NOT NULL, created TEXT NOT NULL,
 ip TEXT, reference TEXT, detail TEXT, expires TEXT
);
CREATE INDEX events_owner ON api_events(owner,id DESC);
CREATE INDEX events_time ON api_events(created);
CREATE INDEX events_expiry ON api_events(expires);
CREATE INDEX events_reference ON api_events(reference);
CREATE TABLE api_windows (owner TEXT PRIMARY KEY, minute INTEGER NOT NULL, hits INTEGER NOT NULL);
CREATE TABLE api_receipts (owner TEXT NOT NULL, transaction_id TEXT NOT NULL, PRIMARY KEY(owner,transaction_id));
CREATE TABLE api_guard(valid INTEGER NOT NULL CHECK(valid=1));
