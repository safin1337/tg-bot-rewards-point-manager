-- Keep dashboard reads independent of journal size and of Telegram update IDs.
CREATE TABLE reward_redemption_totals (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 redemptions INTEGER NOT NULL CHECK(redemptions>=0),
 units INTEGER NOT NULL CHECK(units BETWEEN 0 AND 9007199254740991)
);
INSERT INTO reward_redemption_totals
 SELECT 1,COUNT(*),-COALESCE(SUM(points_delta_units),0)
 FROM reward_history WHERE client IS NOT NULL AND transaction_type='REDEEM';

-- Only active leaderboard generations can be adjusted on a later reversal.
CREATE TABLE reward_earning_periods (
 client TEXT NOT NULL, order_id TEXT NOT NULL, period_type TEXT NOT NULL,
 period_key TEXT NOT NULL, generation INTEGER NOT NULL,
 PRIMARY KEY(client,order_id,period_type),
 FOREIGN KEY(period_type,period_key) REFERENCES leaderboard_periods(period_type,period_key) ON DELETE CASCADE
);
