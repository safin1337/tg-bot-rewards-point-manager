import {env} from "cloudflare:workers";
import {applyD1Migrations} from "cloudflare:test";
import {beforeAll,beforeEach,expect,it} from "vitest";
import type {Env} from "../src/env";
import {handleWebhook} from "../src/index";
import {rewardsApi} from "../src/rewards-api";
import {ownerById,registerOwner,policy} from "../src/api-control";

const control=env.TEST_CONTROL;
const tenant=env.TEST_TENANT;
const admin="123456789";
const member="222222222";
const config:Env={...env,CONTROL_DB:control,TENANT_222222222:tenant,ADMIN_TELEGRAM_ID:admin,
  REWARDS_API_ENABLED:"true",API_KEY_ENCRYPTION_SECRET:"ac".repeat(32)};
let seq=100;
const messages:string[]=[];
let keyboard:{text:string;callback_data:string}[][]=[];
const transport:typeof fetch=async(input,options)=>{
  const payload=JSON.parse(typeof options?.body==="string"?options.body:"{}") as {text?:string;chat_id:number;reply_markup?:{inline_keyboard:typeof keyboard}};
  if (payload.reply_markup) keyboard=payload.reply_markup.inline_keyboard;
  if (payload.text) messages.push(payload.text);
  const ack=(typeof input==="string"?input:input instanceof URL?input.href:input.url).endsWith("/answerCallbackQuery");
  return await Promise.resolve(Response.json({ok:true,result:ack?true:{chat:{id:payload.chat_id},message_id:seq}}));
};
async function telegram(data:string,id=admin,settings=config,chat=id) {
  const from={id:Number(id),username:id===admin?"Owner":"Member"};
  const message={chat:{id:Number(chat)},message_id:++seq,from,text:data};
  const content=data.startsWith("/")?{message}:{callback_query:{id:"test",data:"api:"+data,from,message}};
  messages.length=0;
  keyboard=[];
  const response=await handleWebhook(new Request("https://test/webhook",{method:"POST",
    headers:{"X-Telegram-Bot-Api-Secret-Token":settings.WEBHOOK_SECRET},
    body:JSON.stringify({update_id:seq,...content})}),settings,transport);
  expect(response.status).toBe(200);
  return messages.join("\n");
}

async function issue(id=admin) {
  const user=await ownerById(control,id);
  const revision=user?.revision ?? 0;
  const success=await telegram("generate:"+String(revision),id);
  expect(success).toContain("Key generated");
  expect(success).not.toMatch(/[a-f0-9]{64}/);
  expect(keyboard).toEqual([
    [{text:"👁 View API key",callback_data:"api:view:"+String(revision+1)}],
    [{text:"⬅️ Back",callback_data:"api:home"}]
  ]);
  const view=keyboard[0]?.[0];
  if (!view) throw new Error("Missing View API key button");
  const key=/<code>([a-f0-9]{64})<\/code>/.exec(await telegram(view.callback_data.slice(4),id))?.[1];
  if (!key) throw new Error("Key unavailable");
  return key;
}
async function api(key:string,path="health",body?:Record<string,unknown>,settings=config,ip="192.0.2.1") {
  return rewardsApi(new Request("https://test/api/v1/"+path,{
    headers:{Authorization:"Bearer "+key,"Content-Type":"application/json","Idempotency-Key":"op-"+path.replaceAll("/","-"),
      "CF-Connecting-IP":ip},
    ...(body?{method:"POST",body:JSON.stringify(body)}:{})
  }),settings,transport);
}

beforeAll(async()=>{
  await applyD1Migrations(control,env.CONTROL_MIGRATIONS);
  await applyD1Migrations(tenant,env.TEST_MIGRATIONS);
  await tenant.prepare("CREATE TABLE tenant_identity(id INTEGER PRIMARY KEY,owner TEXT)").run();
  await tenant.prepare("INSERT INTO tenant_identity VALUES(1,?)").bind(member).run();
});
beforeEach(async()=>{
  delete config.API_MEMBERS_ENABLED;
  await env.DB.batch(["reward_earning_periods","reward_links","reward_operations","reward_history",
    "leaderboard_aggregates","customers"].map(table=>env.DB.prepare("DELETE FROM "+table)));
  await control.batch(["api_users","api_windows","api_events","api_receipts"].map(t=>control.prepare("DELETE FROM "+t)));
  await control.prepare("UPDATE api_policy SET enabled=1,revision=0").run();
});
it("keeps private menus, rotates one key, blocks old buttons and protects IPs",async()=>{
  expect(await telegram("/api",member)).toContain("restricted");
  expect(await telegram("settings",member)).not.toContain("API Settings");
  expect(await telegram("home",admin,config,"-100")).toBe("");
  expect(await telegram("home")).toContain("Rule:\n\n");
  const key=await issue();
  expect((await api(key)).status).toBe(200);
  expect(await telegram("generate:0")).not.toContain("Key generated");
  expect((await api(key)).status).toBe(200);
  const second=await issue();
  expect(await telegram("view:1")).not.toContain(second);
  expect((await api(key)).status).toBe(401);
  expect(await telegram("add:2:192.0.2.1")).toContain("updated");
  expect((await api(second,"health",undefined,config,"192.0.2.2")).status).toBe(403);
  expect((await api(second)).status).toBe(200);
  expect(await telegram("toggle:3")).toContain("disabled");
  expect((await api(second)).status).toBe(403);
  expect(await telegram("toggle:4")).toContain("enabled");
  expect((await api(second)).status).toBe(200);
  expect(JSON.stringify(await control.prepare("SELECT * FROM api_users").all())).not.toContain(second);
  expect(await telegram("logs:all")).not.toContain(second);
  const missing={...config,MANAGED_API:"true",REWARDS_CLIENTS:"{}"};
  delete missing.CONTROL_DB;
  expect((await api(second,"health",undefined,missing)).status).toBe(503);
  await control.prepare("DELETE FROM api_policy").run();
  expect((await api(second)).status).toBe(403);
  await control.prepare("INSERT INTO api_policy VALUES(1,1,0)").run();
});
it("enforces physical isolation, approval, scopes, global and individual switches",async()=>{
  const key=await issue();
  await registerOwner(config,control,member);
  expect(await telegram("home",member)).toContain("Unauthorized");
  config.API_MEMBERS_ENABLED="true";
  const other=await issue(member);
  expect(await telegram("settings",member)).toContain("Administrator access required");
  expect(await telegram("logs:all",member)).not.toContain("Activity Logs");
  const body={customer_id:"isolated"};
  expect((await api(other,"customers/create",body)).status).toBe(403);
  expect((await api(other,"customers/balance",{email:"tenant@example.com"})).status).toBe(403);
  expect(await telegram("scope:"+member+":1:email")).toContain("Updated");
  expect((await api(other,"customers/create",body)).status).toBe(403);
  const now=new Date().toISOString();
  await tenant.prepare("INSERT INTO customers(email,created_at_utc,updated_at_utc) VALUES(?,?,?)").bind("tenant@example.com",now,now).run();
  await tenant.prepare("INSERT INTO reward_links SELECT ?,?,id FROM customers").bind("tg-"+member,"isolated").run();
  expect((await api(other,"customers/balance",{email:"tenant@example.com"})).status).toBe(200);
  expect((await api(key,"customers/balance",{email:"tenant@example.com"})).status).toBe(404);
  expect((await api(other,"customers/isolated/balance")).status).toBe(200);
  expect((await api(key,"customers/isolated/balance")).status).toBe(404);
  const missing={...config};
  delete missing.TENANT_222222222;
  expect((await api(other,"health",undefined,missing)).status).toBe(503);
  expect(await telegram("global:0")).toContain("paused");
  expect((await policy(control)).enabled).toBe(0);
  expect((await api(other)).status).toBe(403);
  expect((await api(key)).status).toBe(200);
  expect(await telegram("global:1")).toContain("enabled");
  expect((await api(other)).status).toBe(200);
  expect(await telegram("dosuspend:"+member+":2")).toContain("suspended");
  expect((await api(other)).status).toBe(403);
  expect(await telegram("dosuspend:"+member+":3")).toContain("restored");
  expect((await api(other)).status).toBe(200);
  expect(await telegram("dorevoke:"+member+":4")).toContain("revoked");
  expect((await api(other)).status).toBe(401);
});
it.each([
  [0,0,"0.00","12.30",3],
  [734100,18,"73.41","85.71",21]
] as const)("sends the API purchase receipt for starting units %i",async(units,bdt,before,after,reward)=>{
  const key=await issue();
  const email="receipt@example.com";
  const now=new Date().toISOString();
  if (units) await env.DB.prepare(`INSERT INTO customers(email,point_balance_units,rounded_reward_bdt,created_at_utc,updated_at_utc)
    VALUES(?,?,?,?,?)`).bind(email,units,bdt,now,now).run();
  messages.length=0;
  const response=await api(key,"purchases",{email,order_id:"TEST-615",amount_bdt:615});
  expect(response.status).toBe(200);
  const receipt=await response.json<{rewards_customer_id:number}>();
  expect(messages).toEqual([`🔌 API transaction
Order: TEST-615
Customer: ${String(receipt.rewards_customer_id)}
Operation: PURCHASE
Purchase amount: BDT 615.00

Previous balance: ${before} points
Points earned: 12.30 points

Updated reward balance: ${after} points
Estimated reward value: *BDT ${String(reward)}*`]);
});

it("audits transactions by username, deduplicates DMs and enforces quotas",async()=>{
  const key=await issue();
  const body={customer_id:"customer"};
  expect((await api(key,"customers/create",body)).status).toBe(403);
  const now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO customers(email,created_at_utc,updated_at_utc) VALUES(?,?,?)").bind("admin@example.com",now,now).run();
  await env.DB.prepare("INSERT INTO reward_links SELECT ?,?,id FROM customers").bind("owner",body.customer_id).run();
  messages.length=0;
  keyboard=[];
  for(let i=0;i<2;i++) expect((await api(key,"purchases",{...body,order_id:"ORD-1",amount_bdt:1500})).status).toBe(200);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("Updated reward balance: 30.00 points\nEstimated reward value: *BDT 8*");
  const history=await telegram("/apilog ORD-1");
  expect(history).toContain("@Owner");
  expect(history).toContain("Before 0");
  expect(history).toContain("Customer");
  const day=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  expect(await telegram("/apiday "+day)).toContain("ORD-1");
  expect(history).toContain("retry");
  expect(await telegram("receipts:1")).toContain("OFF");
  messages.length=0;
  keyboard=[];
  expect((await api(key,"redemptions",{...body,order_id:"ORD-2",points:"20"})).status).toBe(200);
  expect(messages).toHaveLength(0);
  expect(await telegram("logs:redeem")).toContain("After 10");
  expect(await telegram("/apiquota "+admin+" 1")).toContain("updated");
  await api(key);
  expect((await api(key)).status).toBe(429);
  expect(await telegram("settings")).toContain("Failed:");
});
