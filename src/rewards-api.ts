import { normalizeEmail } from "./domain/customer-identity";
import type { Env } from "./env";
import { ControlError, managedAuth, finishAudit, type Audit } from "./api-control";
import { leaderboardPeriodKey } from "./domain/leaderboard";
import { DomainError } from "./domain/errors";
import { formatPointUnits, parsePointUnits } from "./domain/points";
import { POINT_UNITS_PER_REWARD_BDT, purchaseToPointUnits, roundRewardBdt, safeBalanceAfter } from "./domain/rewards";
import { LeaderboardRepository } from "./database/leaderboard-repository";
import { mapTransaction } from "./database/validation";

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

function requireValue(ok: unknown, status = 400, code = "invalid_request"): asserts ok {
  if (!ok) throw new ApiError(status, code);
}

function identifier(value: unknown): string {
  requireValue(typeof value === "string" && /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/.test(value));
  return value;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function hash(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,"0")).join("");
}

async function authenticate(request: Request, env: Env, audit:Audit) {
  requireValue(env.REWARDS_API_ENABLED === "true", 503, "disabled");
  const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  requireValue(token,401,"unauthorized");
  if (env.CONTROL_DB || env.MANAGED_API==="true") return managedAuth(request,env,await hash(token),audit);
  requireValue(env.REWARDS_CLIENTS,503,"disabled");
  const clients: unknown = JSON.parse(env.REWARDS_CLIENTS);
  requireValue(object(clients),503,"disabled");
  const config = clients[await hash(token)];
  requireValue(object(config) && Array.isArray(config.scopes),401,"unauthorized");
  const client = identifier(config.client);
  const scopes: unknown[] = config.scopes;
  const limit = await env.DB.prepare(`INSERT INTO reward_limits VALUES (?,unixepoch()/60,1)
    ON CONFLICT(client) DO UPDATE SET minute=excluded.minute,
      requests=CASE WHEN minute=excluded.minute THEN requests+1 ELSE 1 END
    RETURNING requests`).bind(client).first<number>("requests");
  requireValue(limit !== null && limit <= 120,429,"rate_limited");
  return { db:env.DB, client, allow: (scope: string) => { requireValue(scopes.includes(scope),403,"forbidden"); } };
}

async function input(request: Request) {
  requireValue(request.headers.get("content-type")?.split(";")[0] === "application/json",415,"json_required");
  const reader = request.body?.getReader();
  requireValue(reader);
  const decoder = new TextDecoder();
  let size = 0;
  let raw = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.length;
    requireValue(size <= 4096,413,"too_large");
    raw += decoder.decode(chunk.value,{ stream:true });
  }
  const body: unknown = JSON.parse(raw + decoder.decode());
  requireValue(object(body));
  return body;
}

const held = `COALESCE((SELECT SUM(units) FROM reward_holds
  WHERE customer_id=c.id AND status='reserved' AND expires>unixepoch()),0)`;

function emailFrom(body: Record<string,unknown>): string | undefined {
  if (!("email" in body)) return undefined;
  requireValue(typeof body.email === "string" && !("customer_id" in body));
  return normalizeEmail(body.email);
}

async function emailAccount(db:D1Database,email:string,purchase?:{statements:D1PreparedStatement[];timestamp:string}) {
  const row=await db.prepare(`SELECT c.id,c.is_test,c.point_balance_units AS balance,${held} AS held FROM customers c WHERE c.email=?`)
    .bind(email).first<{id:number;is_test:number;balance:number;held:number}>();
  if (!row && purchase) {
    // The identity guard after INSERT rolls back the batch if another writer
    // claimed the predicted AUTOINCREMENT ID before our purchase.
    const id=await db.prepare("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='customers'),0)+1 AS id").first<number>("id");
    requireValue(id && Number.isSafeInteger(id) && id>0,409,"operation_conflict");
    purchase.statements.push(db.prepare("INSERT INTO customers(email,created_at_utc,updated_at_utc) VALUES(?,?,?)")
      .bind(email,purchase.timestamp,purchase.timestamp));
    return {id,balance:0,held:0,creating:true};
  }
  requireValue(row && row.is_test===0,404,"customer_not_found");
  return row;
}

async function account(db: D1Database, client: string, subject: string) {
  const row = await db.prepare(`SELECT c.id, c.point_balance_units AS balance, ${held} AS held
    FROM reward_links l JOIN customers c ON c.id=l.customer_id
    WHERE l.client=? AND l.subject=? AND c.is_test=0`).bind(client,subject)
    .first<{ id:number; balance:number; held:number }>();
  requireValue(row,404,"not_linked");
  return row;
}

function guard(db: D1Database) {
  // A constraint violation rolls the entire batch back if a conditional write lost a race.
  return [db.prepare("INSERT INTO reward_guard VALUES(changes()=1)"), db.prepare("DELETE FROM reward_guard")];
}

async function link(db: D1Database, client: string, subject: string, code: unknown) {
  const statements: D1PreparedStatement[] = [];
  const digest = await hash(identifier(code));
    statements.push(db.prepare(`INSERT INTO reward_links
      SELECT client,?,customer_id FROM reward_codes JOIN customers ON customers.id=customer_id
      WHERE digest=? AND client=? AND (subject=? OR subject='') AND expires>unixepoch() AND is_test=0`)
      .bind(subject,digest,client,subject),
    ...guard(db), db.prepare("DELETE FROM reward_codes WHERE digest=?").bind(digest));
  return statements;
}

async function customerView(db:D1Database,client:string,customer:{id:number;balance:number;held:number},url:URL,action:string) {
    if (action === "history") return await readHistory(db,customer.id,client,url);
    return { rewards_customer_id:customer.id, points_balance:formatPointUnits(customer.balance), available_points:formatPointUnits(customer.balance-customer.held),
      reserved_points:formatPointUnits(customer.held),reward_value_bdt:roundRewardBdt(customer.balance),
      redeemable_bdt:Math.floor((customer.balance-customer.held)/POINT_UNITS_PER_REWARD_BDT) };
}

async function readHistory(db:D1Database, id:number, client:string, url:URL) {
  const limit = Number(url.searchParams.get("limit") ?? 10);
  const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
  const kind = url.searchParams.get("type") ?? "ALL";
  requireValue(Number.isSafeInteger(limit) && limit>0 && limit<=50 && Number.isSafeInteger(before) && before>0
    && ["ALL","EARNED","PURCHASE","MANUAL_ADD","REDEEM","REVERSAL"].includes(kind));
  const {results} = await db.prepare(`SELECT * FROM reward_history WHERE customer_id=? AND id<?
    AND (?='ALL' OR transaction_type=? OR (?='EARNED' AND points_delta_units>0))
    ORDER BY id DESC LIMIT ?`).bind(id,before,kind,kind,kind,limit+1).all();
  const transactions = results.slice(0,limit).map(row => {
    const tx = mapTransaction(row);
    return { id:tx.id, type:tx.transactionType, points_change:formatPointUnits(tx.pointsDeltaUnits),
      balance_after:formatPointUnits(tx.balanceAfterUnits), created_at:tx.createdAtUtc,
      amount_bdt:tx.purchaseAmountBdt, source:row.client === null ? "telegram" : "website",
      order_id:row.client === client ? row.order_id : null };
  });
  return { transactions, next_before:results.length>limit ? transactions.at(-1)?.id : null };
}

const actions = new Map([
  ["purchases","purchase:write"],["purchases/reverse","purchase:reverse"],
  ["redemptions","redeem:write"],["redemptions/reserve","redeem:write"],
  ["redemptions/confirm","redeem:write"],["redemptions/release","redeem:write"],
  ["customers/link","customer:link"]
]);

async function write(request:Request, db:D1Database, client:string, path:string, body:Record<string,unknown>,audit:Audit,retryCreation=true):Promise<Record<string,unknown>> {
  const key = identifier(request.headers.get("Idempotency-Key"));
  const email = emailFrom(body);
  const subject = email ? "email@"+await hash(email) : identifier(body.customer_id);
  if (email) body.email=email;
  const fingerprint = await hash(JSON.stringify([path,Object.keys(body).sort().map(k => [k,body[k]])]));
  const replay = async () => {
    const prior = await db.prepare("SELECT fingerprint,response FROM reward_operations WHERE client=? AND request_key=?")
      .bind(client,key).first<{ fingerprint:string; response:string }>();
    if (!prior) return null;
    requireValue(prior.fingerprint === fingerprint,409,"idempotency_conflict");
    audit.replay=true;
    return JSON.parse(prior.response) as Record<string,unknown>;
  };
  const prior = await replay();
  if (prior) return prior;
  const transaction = crypto.randomUUID();
  const now = new Date();
  const timestamp = now.toISOString();
  const result: Record<string, unknown> = { transaction_id:transaction, ...(email ? {} : {customer_id:subject}) };
  const statements:D1PreparedStatement[] = [];
  let creating=false;
  try {
    if (path.startsWith("customers/")) {
      const code = identifier(body.code);
      statements.push(...await link(db,client,subject,code));
      result.linked = true;
    } else {
      const order = identifier(body.order_id);
      const customer = email
        ? await emailAccount(db,email,path==="purchases" ? {statements,timestamp} : undefined)
        : await account(db,client,subject);
      creating="creating" in customer;
      const {id,balance,held:reserved}=customer;
      if (email) {
        // Bind the resolved identity to this exact atomic mutation, even during an admin edit.
        statements.push(db.prepare("INSERT INTO reward_guard SELECT EXISTS(SELECT 1 FROM customers WHERE id=? AND email=? AND is_test=0)")
          .bind(id,email),db.prepare("DELETE FROM reward_guard"));
      }
      result.order_id = order;
      result.rewards_customer_id = id;
      const boards = new LeaderboardRepository(db);
      let delta = 0;
      let amount:number|null = null;
      if (path === "purchases") {
        requireValue(typeof body.amount_bdt === "number" && Number.isSafeInteger(body.amount_bdt) && body.amount_bdt>0);
        amount = body.amount_bdt;
        delta = purchaseToPointUnits(amount);
        requireValue(delta > 0);
      } else if (path === "purchases/reverse") {
        const earned = await db.prepare(`SELECT points_delta_units FROM reward_history
          WHERE client=? AND customer_id=? AND order_id=? AND transaction_type='PURCHASE'`)
          .bind(client,id,order).first<number>("points_delta_units");
        requireValue(earned,404,"purchase_not_found");
        delta = -earned;
      } else {
        let units:number;
        if (path === "redemptions/confirm" || path === "redemptions/release") {
          const hold = await db.prepare(`SELECT units FROM reward_holds WHERE client=? AND customer_id=? AND order_id=?
            AND status='reserved'`).bind(client,id,order).first<number>("units");
          requireValue(hold,409,"no_active_hold");
          units = hold;
          result.status = path.endsWith("confirm") ? "confirmed" : "released";
          statements.push(db.prepare(`UPDATE reward_holds SET status=? WHERE client=? AND customer_id=? AND order_id=?
            AND status='reserved' AND (?='released' OR expires>unixepoch())`)
            .bind(result.status,client,id,order,result.status),...guard(db));
          if (result.status === "confirmed") delta = -units;
        } else {
          requireValue(typeof body.points === "string");
          units = parsePointUnits(body.points);
          requireValue(units % POINT_UNITS_PER_REWARD_BDT === 0,400,"whole_bdt_required");
          requireValue(units <= balance-reserved,409,"insufficient_available_points");
          if (path === "redemptions/reserve") {
            const expires = Math.floor(now.getTime()/1000)+900;
            result.expires_at = new Date(expires*1000).toISOString();
            result.status = "reserved";
            statements.push(db.prepare(`INSERT INTO reward_holds
              SELECT ?,?,c.id,?,?,'reserved' FROM customers c WHERE c.id=? AND c.is_test=0
              AND c.point_balance_units-${held}>=? AND NOT EXISTS
              (SELECT 1 FROM reward_history WHERE client=? AND order_id=? AND transaction_type='REDEEM')`)
              .bind(client,order,units,expires,id,units,client,order),...guard(db));
          } else {
            delta = -units;
            statements.push(db.prepare(`INSERT INTO reward_guard SELECT NOT EXISTS(
              SELECT 1 FROM reward_holds WHERE client=? AND order_id=?)`).bind(client,order),
            db.prepare("DELETE FROM reward_guard"));
          }
        }
        result.points = formatPointUnits(units);
        result.discount_bdt = units/POINT_UNITS_PER_REWARD_BDT;
      }
      if (delta !== 0) {
        const after = safeBalanceAfter(balance,delta);
        const type = delta>0 ? "PURCHASE" : path === "purchases/reverse" ? "REVERSAL" : "REDEEM";
        statements.push(db.prepare(`UPDATE customers AS c SET point_balance_units=?,rounded_reward_bdt=?,updated_at_utc=?
          WHERE c.id=? AND c.is_test=0 AND point_balance_units=? AND ?>=${held}`)
          .bind(after,roundRewardBdt(after),timestamp,id,balance,after),...guard(db),
        db.prepare(`INSERT INTO reward_history(customer_id,transaction_type,purchase_amount_bdt,points_delta_units,
          balance_before_units,balance_after_units,rounded_reward_before_bdt,rounded_reward_after_bdt,
          transaction_reward_rounded_bdt,created_at_utc,client,order_id,transaction_id)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,type,amount,delta,balance,after,roundRewardBdt(balance),
          roundRewardBdt(after),roundRewardBdt(Math.abs(delta)),timestamp,client,order,transaction));
        if (type === "PURCHASE") {
          statements.push(...boards.earningStatements(id,delta,timestamp),boards.retentionStatement(now),
            db.prepare(`INSERT INTO reward_earning_periods
              SELECT ?,?,period_type,period_key,current_generation FROM leaderboard_periods
              WHERE (period_type='WEEK' AND period_key=?) OR (period_type='MONTH' AND period_key=?)`)
              .bind(client,order,leaderboardPeriodKey("WEEK",now),leaderboardPeriodKey("MONTH",now)));
        } else if (type === "REDEEM") {
          statements.push(db.prepare(`UPDATE reward_redemption_totals
            SET redemptions=redemptions+1,units=units+? WHERE singleton=1`).bind(-delta),...guard(db));
        } else {
          const match = `customer_id=? AND (period_type,period_key,generation) IN
            (SELECT period_type,period_key,generation FROM reward_earning_periods WHERE client=? AND order_id=?)`;
          statements.push(
            db.prepare(`DELETE FROM leaderboard_aggregates WHERE ${match} AND earned_point_units=?`)
              .bind(id,client,order,-delta),
            db.prepare(`UPDATE leaderboard_aggregates SET earned_point_units=earned_point_units+?,updated_at_utc=?
              WHERE ${match}`).bind(delta,timestamp,id,client,order));
        }
        result.type = type;
        result.points_change = formatPointUnits(delta);
        result.previous_balance = formatPointUnits(balance);
        if (amount!==null) result.amount_bdt=amount;
        result.current_balance = formatPointUnits(after);
        result.reward_value_bdt = roundRewardBdt(after);
      }
    }
    // Save the authoritative rewards ID in the same batch, including for a replay.
    if (result.linked) {
      statements.push(db.prepare(`INSERT INTO reward_operations
        SELECT ?,?,?,?, ?,json_set(?, '$.rewards_customer_id', customer_id),?
        FROM reward_links WHERE client=? AND subject=? RETURNING response`)
        .bind(client,key,fingerprint,transaction,subject,JSON.stringify(result),timestamp,client,subject));
      const rows = await db.batch<{response:string}>(statements);
      const receipt = rows.at(-1)?.results[0];
      if (!receipt) throw new Error("Missing link receipt");
      return JSON.parse(receipt.response) as Record<string,unknown>;
    }
    statements.push(db.prepare("INSERT INTO reward_operations VALUES(?,?,?,?,?,?,?)")
      .bind(client,key,fingerprint,transaction,subject,JSON.stringify(result),timestamp));
    await db.batch(statements);
    return result;
  } catch (error) {
    const duplicate = await replay();
    if (duplicate) return duplicate;
    if (error instanceof Error && /constraint failed/i.test(error.message)) {
      if (creating && retryCreation) return write(request,db,client,path,body,audit,false);
      throw new ApiError(409,"operation_conflict");
    }
    throw error;
  }
}

async function route(request: Request, env: Env,audit:Audit) {
  const { client, allow, db } = await authenticate(request,env,audit);
  const url = new URL(request.url);
  const path = url.pathname.slice("/api/v1/".length);
  if (request.method === "GET") {
    if (path === "health") return { status:"ok" };
    const [resource,id,action,...rest] = path.split("/");
    requireValue(rest.length === 0,404,"not_found");
    if (resource === "transactions" && action === undefined) {
      allow("transaction:read");
      const receipt = await db.prepare("SELECT response FROM reward_operations WHERE client=? AND transaction_id=?")
        .bind(client,identifier(id)).first<string>("response");
      requireValue(receipt,404,"not_found");
      return JSON.parse(receipt) as Record<string,unknown>;
    }
    requireValue(resource === "customers" && (action === "history" || action === "balance"),404,"not_found");
    allow(action+":read");
    const customer = await account(db,client,identifier(id));
    return customerView(db,client,customer,url,action);
  }
  requireValue(request.method === "POST",405,"method_not_allowed");
  requireValue(path!=="customers/create" && path!=="customers/link-code",403,"telegram_only");
  if (path==="customers/balance" || path==="customers/history") {
    const action=path==="customers/history"?"history":"balance";
    allow(action+":read");
    allow("customer:email");
    const email=emailFrom(await input(request));
    requireValue(email);
    const customer=await emailAccount(db,email);
    return customerView(db,client,customer,url,action);
  }
  const scope = actions.get(path);
  requireValue(scope,404,"not_found");
  allow(scope);
  const body=await input(request);
  if ("email" in body) {
    requireValue(path!=="customers/link",403,"telegram_only");
    allow("customer:email");
  }
  return write(request,db,client,path,body,audit);
}

export async function rewardsApi(request: Request, env: Env,transport:typeof fetch=fetch): Promise<Response> {
  const audit:Audit={};
  let status = 200;
  let payload:unknown;
  try {
    payload = await route(request,env,audit);
  } catch (error) {
    if (error instanceof ApiError || error instanceof ControlError) {
      status = error.status;
      payload = { error:error.code };
    } else if (error instanceof DomainError || error instanceof SyntaxError) {
      status = error instanceof DomainError && error.code === "INSUFFICIENT_BALANCE" ? 409 : 400;
      payload = { error:error instanceof DomainError ? error.code : "invalid_json" };
    } else {
      status = 503;
      payload = { error:"temporarily_unavailable" };
    }
  }
  try {
    await finishAudit(env,audit,status,payload,transport);
  } catch {
    console.error("API audit completion failed");
  }
  console.info({ event:"rewards_api",method:request.method,status });
  return Response.json(payload,{ status, headers:{"Cache-Control":"no-store"} });
}
