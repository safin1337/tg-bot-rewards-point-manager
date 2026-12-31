import type { RewardTransaction, TransactionType } from "../types/models";
import { mapTransaction } from "./validation";

export interface TransactionPage {
  transactions: RewardTransaction[];
  hasNext: boolean;
}

export interface ExportTransaction extends RewardTransaction {
  whatsappNumber: string | null;
  whatsappUsername: string | null;
  telegramUsername: string | null;
  email: string | null;
  isTest: boolean;
}

export class TransactionRepository {
  constructor(private readonly db: D1Database) {}

  async findByUpdateId(updateId: number): Promise<RewardTransaction | null> {
    const row = await this.db
      .prepare("SELECT * FROM transactions WHERE telegram_update_id = ?")
      .bind(updateId)
      .first();
    return row === null ? null : mapTransaction(row);
  }

  async findLatestEarningForCustomer(customerId: number): Promise<RewardTransaction | null> {
    if (!Number.isSafeInteger(customerId) || customerId <= 0) {
      throw new Error("Invalid customer ID.");
    }
    const row = await this.db
      .prepare(
        `SELECT * FROM reward_history
         WHERE customer_id = ?
           AND transaction_type IN ('PURCHASE', 'MANUAL_ADD')
         ORDER BY created_at_utc DESC, id DESC
         LIMIT 1`
      )
      .bind(customerId)
      .first();
    if (row === null) return null;
    const transaction = mapTransaction(row);
    if (transaction.transactionType === "REDEEM") {
      throw new Error("Invalid latest earning transaction.");
    }
    return transaction;
  }

  insertStatement(values: {
    customerId: number;
    transactionType: TransactionType;
    purchaseAmountBdt: number | null;
    pointsDeltaUnits: number;
    balanceBeforeUnits: number;
    balanceAfterUnits: number;
    roundedRewardBeforeBdt: number;
    roundedRewardAfterBdt: number;
    transactionRewardRoundedBdt: number;
    note: string | null;
    telegramUpdateId: number;
    createdAtUtc: string;
  }): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO transactions (
           customer_id, transaction_type, purchase_amount_bdt, points_delta_units,
           balance_before_units, balance_after_units, rounded_reward_before_bdt,
           rounded_reward_after_bdt, transaction_reward_rounded_bdt, note,
           telegram_update_id, created_at_utc
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE changes() = 1`
      )
      .bind(
        values.customerId,
        values.transactionType,
        values.purchaseAmountBdt,
        values.pointsDeltaUnits,
        values.balanceBeforeUnits,
        values.balanceAfterUnits,
        values.roundedRewardBeforeBdt,
        values.roundedRewardAfterBdt,
        values.transactionRewardRoundedBdt,
        values.note,
        values.telegramUpdateId,
        values.createdAtUtc
      );
  }

  pruneStatement(customerId: number): D1PreparedStatement {
    return this.db
      .prepare(
        `DELETE FROM transactions
         WHERE customer_id = ?
           AND id IN (
             SELECT id FROM transactions
             WHERE customer_id = ?
             ORDER BY created_at_utc DESC, id DESC
             LIMIT -1 OFFSET 40
           )`
      )
      .bind(customerId, customerId);
  }

  async listForCustomer(customerId: number, page: number): Promise<TransactionPage> {
    if (!Number.isSafeInteger(customerId) || customerId <= 0) throw new Error("Invalid customer ID.");
    if (!Number.isSafeInteger(page) || page < 0) throw new Error("Invalid history page.");
    if (page >= 8) return { transactions: [], hasNext: false };
    const pageSize = 5;
    const result = await this.db
      .prepare(
        `SELECT * FROM reward_history
         WHERE customer_id = ?
         ORDER BY created_at_utc DESC, id DESC
         LIMIT ? OFFSET ?`
      )
      .bind(customerId, pageSize + 1, page * pageSize)
      .all();
    const mapped = result.results.map(mapTransaction);
    return { transactions: mapped.slice(0, pageSize), hasNext: page < 7 && mapped.length > pageSize };
  }

  async countAllUpTo(limit: number): Promise<number> {
    const row = await this.db.prepare("SELECT COUNT(*) AS count FROM transactions").first<{ count: number }>();
    if (row === null || !Number.isSafeInteger(row.count) || row.count < 0) {
      throw new Error("Invalid transaction count.");
    }
    return Math.min(row.count, limit + 1);
  }

  async listAll(limit: number): Promise<ExportTransaction[]> {
    const result = await this.db
      .prepare(
        `SELECT t.*, c.whatsapp_number, c.whatsapp_username, c.telegram_username, c.email, c.is_test
         FROM transactions t
         JOIN customers c ON c.id = t.customer_id
         ORDER BY t.id ASC
         LIMIT ?`
      )
      .bind(limit)
      .all();
    return result.results.map((value: unknown) => {
      const transaction = mapTransaction(value);
      if (
        typeof value !== "object"
        || value === null
        || !("whatsapp_number" in value)
        || !("whatsapp_username" in value)
        || !("telegram_username" in value)
        || !("email" in value)
        || !("is_test" in value)
      ) {
        throw new Error("Invalid transaction export row.");
      }
      const phone = value.whatsapp_number;
      const whatsappUsername = value.whatsapp_username;
      const telegramUsername = value.telegram_username;
      const isTest = value.is_test;
      if (
        (phone !== null && typeof phone !== "string")
        || (whatsappUsername !== null && typeof whatsappUsername !== "string")
        || (telegramUsername !== null && typeof telegramUsername !== "string")
        || (isTest !== 0 && isTest !== 1)
      ) throw new Error("Invalid transaction export row.");
      return {
        ...transaction,
        whatsappNumber: phone,
        whatsappUsername,
        telegramUsername,
        email: typeof value.email === "string" ? value.email : null,
        isTest: isTest === 1
      };
    });
  }
}
