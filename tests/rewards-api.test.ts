import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { CustomerRepository } from "../src/database/customer-repository";
import worker from "../src/index";
import { RewardMutationService } from "../src/application/mutation-service";
import { TransactionRepository } from "../src/database/transaction-repository";
import { DashboardRepository } from "../src/database/dashboard-repository";

beforeEach(async () => {
  await env.DB.prepare("UPDATE reward_redemption_totals SET redemptions=0, units=0").run();
  await env.DB.batch(["reward_earning_periods","reward_holds","reward_links","reward_codes","reward_operations","reward_history",
    "leaderboard_aggregates","transactions","mutation_receipts","customers"].map(table=>env.DB.prepare("DELETE FROM "+table)));
});

const token = "synthetic-client-key".repeat(2);
const other = "other-test-client".repeat(2);
async function digest(value:string) {
  const bytes = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,"0")).join("");
}
async function api(path:string,body?:Record<string,unknown>,key="test",auth=token) {
  const clients = {
    [await digest(token)]:{client:"shop",scopes:["balance:read","history:read","customer:email","customer:link",
      "purchase:write","purchase:reverse","redeem:write","transaction:read","link:issue"]},
    [await digest(other)]:{client:"other",scopes:["balance:read","transaction:read"]}
  };
  const response = await worker.fetch(new Request("https://example.test/api/v1/"+path,{
    headers:{"Content-Type":"application/json",Authorization:"Bearer "+auth,"Idempotency-Key":key},
    ...(body ? {method:"POST",body:JSON.stringify(body)} : {})
  }),{...env,BOT_TOKEN:"test",WEBHOOK_SECRET:"test",ADMIN_TELEGRAM_ID:"1",
    REWARDS_API_ENABLED:"true",REWARDS_CLIENTS:JSON.stringify(clients)});
  return {status:response.status,data:await response.json<Record<string,unknown>>()};
}
const customer = {customer_id:"abc"};
const purchase = {...customer,order_id:"order",amount_bdt:1500};
const hold = {...customer,order_id:"checkout",points:"28"};
const balance = "customers/abc/balance";
async function createLinkedFixture() {
  const now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO customers(telegram_username,created_at_utc,updated_at_utc) VALUES(?,?,?)").bind("Fixture",now,now).run();
  await env.DB.prepare("INSERT INTO reward_links SELECT ?,?,id FROM customers WHERE telegram_username=?").bind("shop","abc","Fixture").run();
}
async function setup() {
  await createLinkedFixture();
  expect((await api("purchases",purchase,"earn")).data).toMatchObject({current_balance:"30"});
}

it("denies unauthenticated, wrong-scope and cross-client access",async()=>{
  await setup();
  expect((await api(balance,undefined,"x","invalid")).status).toBe(401);
  expect((await api(balance,undefined,"x",other)).status).toBe(404);
  expect((await api("purchases",purchase,"x",other)).status).toBe(403);
  expect((await api("customers/link-code",customer,"x",other)).status).toBe(403);
  expect((await api("purchases",{...purchase,amount_bdt:1.5},"x")).status).toBe(400);
  expect((await api("redemptions",{...hold,points:"1.0001"},"x")).status).toBe(400);
});

it("serializes simultaneous retries and rejects changed payload or duplicate order",async()=>{
  await createLinkedFixture();
  const [one,two] = await Promise.all([api("purchases",purchase,"earn"),api("purchases",purchase,"earn")]);
  expect(one.status).toBe(200);
  expect(two).toEqual(one);
  expect(await api("transactions/"+String(one.data.transaction_id))).toEqual(one);
  expect((await api("purchases",{...purchase,amount_bdt:500},"earn")).status).toBe(409);
  expect((await api("purchases",purchase,"another")).status).toBe(409);
  expect((await api(balance)).data.points_balance).toBe("30");
  expect((await api("purchases/reverse",purchase,"reverse")).data.current_balance).toBe("0");
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM leaderboard_aggregates").first("n")).toBe(0);
});

it("protects reservations from Telegram and other checkouts and confirms once",async()=>{
  await setup();
  expect((await api("redemptions/reserve",hold,"hold")).data.discount_bdt).toBe(7);
  expect((await api(balance)).data.available_points).toBe("2");
  expect((await api("redemptions",{...hold,order_id:"other"},"another")).status).toBe(409);
  const id = await env.DB.prepare("SELECT customer_id FROM reward_links WHERE subject='abc'").first<number>("customer_id");
  if (!id) throw new Error("missing link");
  await expect(new RewardMutationService(env.DB).mutate({customerId:id,type:"REDEEM",pointUnits:40000,
    purchaseAmountBdt:null,note:null,telegramUpdateId:101,expectedBalanceUnits:300000})).rejects.toThrow();
  const confirmed = await api("redemptions/confirm",hold,"pay");
  expect(confirmed.data.current_balance).toBe("2");
  expect(await api("redemptions/confirm",hold,"pay")).toEqual(confirmed);
  expect((await api("redemptions/release",hold,"cancel")).status).toBe(409);
  expect((await api("purchases/reverse",purchase,"reverse")).status).toBe(409);
  expect((await new DashboardRepository(env.DB).summary()).lifetimeRedeemedPointUnits).toBe(280000);
  expect((await new TransactionRepository(env.DB).listForCustomer(id,0)).transactions.map(t=>t.transactionType))
    .toEqual(["REDEEM","PURCHASE"]);
});

it("releases or expires holds without changing balance",async()=>{
  await setup();
  await api("redemptions/reserve",hold,"hold");
  expect((await api("redemptions/release",hold,"release")).status).toBe(200);
  const next = {...hold,order_id:"second"};
  await api("redemptions/reserve",next,"next");
  await env.DB.prepare("UPDATE reward_holds SET expires=0").run();
  expect((await api("redemptions/confirm",next,"late")).status).toBe(409);
  expect((await api(balance)).data.available_points).toBe("30");
  expect((await api("redemptions",{...hold,order_id:"direct"},"redeem")).data.current_balance).toBe("2");
});

it("claims Telegram codes once and returns the original rewards ID and balance",async()=>{
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO customers(id,telegram_username,point_balance_units,rounded_reward_bdt,created_at_utc,updated_at_utc)
    VALUES(1054,'Existing',1200000,30,?,?)`).bind(now,now).run();
  const code = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO reward_codes VALUES(?,'shop','',1054,unixepoch()-1)").bind(await digest(code)).run();
  expect((await api("customers/link",{...customer,code},"expired")).status).toBe(409);
  await env.DB.prepare("UPDATE reward_codes SET expires=unixepoch()+600").run();
  const result = await api("customers/link",{...customer,code},"claim");
  expect(result.data).toMatchObject({linked:true,rewards_customer_id:1054});
  expect(await api("customers/link",{...customer,code},"claim")).toEqual(result);
  expect((await api("customers/link",{customer_id:"second",code},"used")).status).toBe(409);
  expect((await api(balance)).data).toMatchObject({points_balance:"120",rewards_customer_id:1054});
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM customers").first("n")).toBe(1);
});

it("links only the intended subject and preserves Telegram history past pruning",async()=>{
  const now = new Date().toISOString();
  const row = await env.DB.prepare("INSERT INTO customers(telegram_username,created_at_utc,updated_at_utc) VALUES ('Existing',?,?) RETURNING id")
    .bind(now,now).first<{id:number}>();
  if (!row) throw new Error("missing customer");
  const code = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO reward_codes VALUES(?,?,?, ?,unixepoch()+600)").bind(await digest(code),"shop","abc",row.id).run();
  expect(typeof code).toBe("string");
  expect((await api("customers/link",{customer_id:"wrong",code},"wrong")).status).toBe(409);
  expect((await api("customers/link",{...customer,code},"right")).status).toBe(200);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM reward_codes").first("n")).toBe(0);
  const service = new RewardMutationService(env.DB);
  for(let i=0;i<41;i++) await service.mutate({customerId:row.id,telegramUpdateId:i+1,type:"MANUAL_ADD",
    note:"private",pointUnits:10000,expectedBalanceUnits:i*10000,purchaseAmountBdt:null});
  const history = await api("customers/abc/history?limit=40&type=EARNED");
  expect(history.data.transactions).toHaveLength(40);
  expect(JSON.stringify(history)).not.toContain("private");
  expect((await api("customers/abc/history?before="+String(history.data.next_before))).data.transactions).toHaveLength(1);
  expect((await api(balance)).data.points_balance).toBe("41");
});

it("migrates populated D1 without losing customer flags, merges, or history",async()=>{
  const db = env.MIGRATION_DB;
  const index = env.TEST_MIGRATIONS.findIndex(m=>m.name==="0012_rewards_api.sql");
  expect(index).toBeGreaterThan(0);
  await applyD1Migrations(db,env.TEST_MIGRATIONS.slice(0,index));
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO customers(id,telegram_username,is_test,created_at_utc,updated_at_utc)
    VALUES (10,'Test',1,?,?)`).bind(now,now).run();
  await db.prepare("INSERT INTO customer_merge_receipts VALUES ('abcdef',9,10,10,NULL,4,0,0,0,?,1)").bind(now).run();
  await db.prepare(`INSERT INTO transactions VALUES(1,10,'MANUAL_ADD',NULL,1,0,1,0,0,0,NULL,10,?)`).bind(now).run();
  const emailIndex=env.TEST_MIGRATIONS.findIndex(m=>m.name==="0014_customer_email.sql");
  expect(emailIndex).toBeGreaterThan(index);
  await applyD1Migrations(db,env.TEST_MIGRATIONS.slice(index,emailIndex));
  await db.prepare("INSERT INTO reward_links VALUES('shop','existing',10)").run();
  await db.prepare("INSERT INTO reward_holds VALUES('shop','order',10,10,unixepoch()+600,'reserved')").run();
  await applyD1Migrations(db,env.TEST_MIGRATIONS.slice(emailIndex));
  expect(await db.prepare("SELECT email,subject,units FROM customers c JOIN reward_links l ON l.customer_id=c.id JOIN reward_holds h ON h.customer_id=c.id WHERE c.id=10").first()).toEqual({email:null,subject:"existing",units:10});
  expect(await db.prepare("SELECT is_test FROM customers WHERE id=10").first("is_test")).toBe(1);
  expect(await db.prepare("SELECT target_customer_id FROM customer_merge_receipts").first("target_customer_id")).toBe(10);
  expect(await db.prepare("SELECT customer_id FROM reward_history").first("customer_id")).toBe(10);
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});

it("credits an existing email only once and uses the same account for history and redemption",async()=>{
  await createLinkedFixture();
  const identity={email:"buyer+one@example.com"};
  await env.DB.prepare("UPDATE customers SET email=?").bind(identity.email).run();
  const order={...identity,order_id:"email-order",amount_bdt:1500};
  const earned=await api("purchases",{...order,email:" Buyer+ONE@Example.COM "},"earn");
  expect(earned.data).toMatchObject({current_balance:"30"});
  expect(await api("purchases",order,"earn")).toEqual(earned);
  expect((await api(balance)).data.points_balance).toBe("30");
  expect((await api("customers/balance",identity)).data.points_balance).toBe("30");
  expect((await api("customers/history?type=EARNED",identity)).data.transactions).toHaveLength(1);
  const reserve={...identity,order_id:"cart",points:"28"};
  expect((await api("redemptions/reserve",reserve,"reserve")).status).toBe(200);
  const customers=new CustomerRepository(env.DB);
  await expect(customers.changeIdentifier(Number(earned.data.rewards_customer_id),"EMAIL",identity.email,null,new Date().toISOString())).rejects.toThrow();
  expect((await api("redemptions/release",reserve,"release")).status).toBe(200);
  expect((await api("redemptions",{...identity,order_id:"use",points:"28"},"use")).data.current_balance).toBe("2");
  expect(JSON.stringify(await env.DB.prepare("SELECT * FROM reward_operations").all())).not.toContain(identity.email);
});

it("requires Telegram-managed identities and explicit email permission",async()=>{
  const email="unknown@example.com";
  expect((await api("customers/create",customer)).status).toBe(403);
  expect((await api("customers/link-code",{...customer,rewards_id:1})).status).toBe(403);
  expect((await api("customers/balance",{email},"x",other)).status).toBe(403);
  expect((await api("purchases",{...purchase,email})).status).toBe(400);
  expect((await api("purchases",{email:"a..b@example.com",order_id:"x",amount_bdt:1500})).status).toBe(400);
  expect((await api("purchases",{email,order_id:"x",amount_bdt:0})).status).toBe(400);
  expect((await api("purchases",{email,order_id:"x",amount_bdt:1500},"x",other)).status).toBe(403);
  expect((await api("redemptions",{email,order_id:"x",points:"4"})).status).toBe(404);
  expect(await api("customers/balance",{email})).toEqual({status:404,data:{error:"customer_not_found"}});
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM customers").first("n")).toBe(0);
});

it("creates and credits one email customer atomically across retries and order conflicts",async()=>{
  const first={email:" New+Buyer@Example.com ",order_id:"first",amount_bdt:1500};
  const normalized={...first,email:"new+buyer@example.com"};
  const [a,b]=await Promise.all([api("purchases",first),api("purchases",normalized)]);
  expect(a.status).toBe(200);
  expect(b).toEqual(a);
  expect(a.data).toMatchObject({previous_balance:"0",current_balance:"30"});
  const next=await api("purchases",{...normalized,order_id:"second"},"second");
  expect(next.data).toMatchObject({rewards_customer_id:a.data.rewards_customer_id,current_balance:"60"});
  expect((await api("purchases",{...first,email:"different@example.com"},"duplicate")).status).toBe(409);
  expect((await env.DB.prepare("SELECT id,email,point_balance_units,is_test FROM customers").all()).results)
    .toEqual([{id:a.data.rewards_customer_id,email:normalized.email,point_balance_units:600000,is_test:0}]);
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM reward_history").first("n")).toBe(2);
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM leaderboard_aggregates WHERE earned_point_units=600000").first("n")).toBe(2);
  await env.DB.prepare("UPDATE customers SET is_test=1").run();
  expect((await api("purchases",{...first,order_id:"test-only"},"protected")).status).toBe(404);
});
