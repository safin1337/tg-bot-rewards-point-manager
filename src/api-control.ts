import { formatPointUnitsForDisplay, parsePointUnits } from "./domain/points";
import { formatPurchaseAmountBdt } from "./utils/bdt";
import type { Env } from "./env";
import { TelegramClient } from "./telegram/client";
import { escapeHtml } from "./utils/html";

export const scopes = ["balance:read","history:read","customer:email","customer:link","purchase:write",
  "purchase:reverse","redeem:write","transaction:read"] as const;

export interface Owner {
  owner:string; username:string|null; binding:string; client:string; enabled:number; suspended:number;
  digest:string|null; sealed:string|null; suffix:string|null; ips:string; scopes:string;
  revision:number; quota:number; receipts:number; created:string; last_used:string|null;
}

export interface Policy {enabled:number;revision:number}

export async function policy(db:D1Database) {
  const row = await db.prepare("SELECT * FROM api_policy WHERE id=1").first<Policy>();
  if (!row) throw new Error("Missing policy");
  return row;
}

export function list(json:string):string[] {
  const items:unknown = JSON.parse(json);
  if (!Array.isArray(items) || items.some(item=>typeof item!=="string")) throw new Error("Invalid control");
  return items as string[];
}

export function ipv4(value:string) {
  return value.split(".").length===4 && value.split(".").every(piece=>/^(0|[1-9]\d{0,2})$/.test(piece) && Number(piece)<=255);
}

export async function database(env:Env, owner:string, binding:string) {
  if (owner===env.ADMIN_TELEGRAM_ID && binding==="DB") return env.DB;
  if (owner===env.ADMIN_TELEGRAM_ID || binding!=="TENANT_"+owner) throw new Error("Invalid assignment");
  const db=env[`TENANT_${owner}`];
  if (!db || db===env.DB || db===env.CONTROL_DB ||
    await db.prepare("SELECT owner FROM tenant_identity WHERE id=1").first("owner")!==owner)
    throw new Error("Tenant unavailable");
  return db;
}

export function ownerById(db:D1Database,id:string) {
  return db.prepare("SELECT * FROM api_users WHERE owner=?").bind(id).first<Owner>();
}

export async function registerOwner(env:Env,db:D1Database,id:string) {
  if (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error("Invalid ID");
  const admin=id===env.ADMIN_TELEGRAM_ID;
  const binding=admin?"DB":"TENANT_"+id;
  await database(env,id,binding);
  const client=admin ? env.REWARDS_LINK_CLIENT ?? "owner" : "tg-"+id;
  if (!/^[\w-][\w.:-]{0,127}$/.test(client)) throw new Error("Invalid client");
  const now=new Date().toISOString();
  await db.batch([
    db.prepare(`INSERT INTO api_users(owner,binding,client,scopes,created) VALUES(?,?,?,?,?)
      ON CONFLICT(owner) DO NOTHING`).bind(id,binding,client,JSON.stringify(admin?scopes:scopes.slice(0,2)),now),
    db.prepare(`INSERT INTO api_events(owner,action,status,created,detail)
      SELECT ?,'Approved',200,?,? WHERE changes()=1`).bind(id,now,"By administrator "+env.ADMIN_TELEGRAM_ID)
  ]);
}

export async function digestKey(value:string) {
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,"0")).join("");
}

async function encryption(secret?:string) {
  if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) throw new Error("Encryption unavailable");
  const bytes=Uint8Array.from(secret.match(/../g) ?? [],x=>parseInt(x,16));
  return crypto.subtle.importKey("raw",bytes,"AES-GCM",false,["encrypt","decrypt"]);
}

export async function newKey(env:Env,id:string) {
  const token=Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,"0")).join("");
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:new TextEncoder().encode(id)},
    await encryption(env.API_KEY_ENCRYPTION_SECRET),new TextEncoder().encode(token));
  return {digest:await digestKey(token),suffix:token.slice(-4),
    sealed:btoa(String.fromCharCode(...iv,...new Uint8Array(encrypted)))};
}

export async function reveal(env:Env,user:Owner) {
  const data=Uint8Array.from(atob(user.sealed ?? ""),x=>x.charCodeAt(0));
  const result=await crypto.subtle.decrypt({name:"AES-GCM",iv:data.slice(0,12),
    additionalData:new TextEncoder().encode(user.owner)},await encryption(env.API_KEY_ENCRYPTION_SECRET),data.slice(12));
  const token=new TextDecoder().decode(result);
  if (await digestKey(token)!==user.digest) throw new Error("Invalid key");
  return token;
}

export async function notify(env:Env,user:Owner,text:string,transport:typeof fetch=fetch) {
  try {
    await new TelegramClient(env.BOT_TOKEN,transport).sendMessage(Number(user.owner),escapeHtml(text));
  } catch {
    console.warn("API notification delivery failed");
  }
}

export class ControlError extends Error {
  constructor(readonly status:number, readonly code:string) { super(code); }
}

export interface Audit {
  user?:Owner; event?:number; action?:string; replay?:boolean;
}

function operation(request:Request) {
  const path=new URL(request.url).pathname.slice("/api/v1/".length);
  if (path==="customers/balance" || path==="customers/history" || /^customers\/[^/]+\/(balance|history)$/.test(path)) return path.endsWith("balance")?"balance":"history";
  if (/^transactions\/[^/]+$/.test(path)) return "receipt";
  return ["health","customers/link","purchases","purchases/reverse","redemptions",
    "redemptions/reserve","redemptions/release","redemptions/confirm"].includes(path)?path:"other";
}

export async function managedAuth(request:Request,env:Env,digest:string,audit:Audit) {
  const db=env.CONTROL_DB;
  if (!db || !env.ADMIN_TELEGRAM_ID) throw new ControlError(503,"unavailable");
  const user=await db.prepare("SELECT * FROM api_users WHERE digest=?").bind(digest).first<Owner>();
  if (!user) throw new ControlError(401,"unauthorized");
  const admin=user.owner===env.ADMIN_TELEGRAM_ID;
  const ip=request.headers.get("CF-Connecting-IP") ?? "";
  const now=new Date();
  const action=operation(request);
  const expires=new Date(now.getTime()+7*86400000).toISOString();
  const [event,window]=await db.batch<{hits:number}>([
    db.prepare(`INSERT INTO api_events(owner,username,action,status,created,ip,expires)
      VALUES(?,?,?,0,?,?,?)`).bind(user.owner,user.username,action,now.toISOString(),/^[a-fA-F0-9:.]{1,45}$/.test(ip)?ip:null,expires),
    db.prepare(`INSERT INTO api_windows VALUES(?,unixepoch()/60,1) ON CONFLICT(owner)
      DO UPDATE SET minute=excluded.minute,hits=CASE WHEN minute=excluded.minute THEN hits+1 ELSE 1 END RETURNING hits`).bind(user.owner),
    db.prepare("UPDATE api_users SET last_used=? WHERE owner=?").bind(now.toISOString(),user.owner),
    db.prepare("DELETE FROM api_events WHERE id IN (SELECT id FROM api_events WHERE expires<? LIMIT 100)").bind(now.toISOString())
  ]);
  if (!event || !window) throw new ControlError(503,"unavailable");
  audit.event=event.meta.last_row_id;
  audit.user=user;
  audit.action=action;
  if (Number(window.results[0]?.hits)>user.quota) throw new ControlError(429,"rate_limited");
  const allowed=list(user.ips);
  if (allowed.length && !allowed.includes(ip)) throw new ControlError(403,"ip_denied");
  const tenant=await database(env,user.owner,user.binding);
  const active=await db.prepare(`SELECT 1 FROM api_users u JOIN api_policy p ON p.id=1
    WHERE u.owner=? AND u.digest=? AND u.revision=? AND u.enabled=1 AND u.suspended=0
    AND (?=1 OR (p.enabled=1 AND ?=1))`).bind(user.owner,digest,user.revision,admin?1:0,
      env.API_MEMBERS_ENABLED==="true"?1:0).first();
  if (!active) throw new ControlError(403,"access_paused");
  return {client:user.client,db:tenant,allow:(scope:string)=>{
    if (!list(user.scopes).includes(scope)) throw new ControlError(403,"forbidden");
  }};
}

function purchaseReceipt(body:Record<string,unknown>):string | undefined {
  if (body.type!=="PURCHASE" || typeof body.order_id!=="string" || typeof body.rewards_customer_id!=="number"
    || typeof body.amount_bdt!=="number" || typeof body.reward_value_bdt!=="number"
    || typeof body.previous_balance!=="string" || typeof body.points_change!=="string"
    || typeof body.current_balance!=="string") return;
  const points=(value:string)=>formatPointUnitsForDisplay(value==="0" ? 0 : parsePointUnits(value));
  return [
    "🔌 API transaction",
    "Order: "+body.order_id,
    "Customer: "+String(body.rewards_customer_id),
    "Operation: PURCHASE",
    "Purchase amount: BDT "+formatPurchaseAmountBdt(body.amount_bdt),
    "",
    "Previous balance: "+points(body.previous_balance)+" points",
    "Points earned: "+points(body.points_change)+" points",
    "",
    "Updated reward balance: "+points(body.current_balance)+" points",
    "Estimated reward value: *BDT "+String(body.reward_value_bdt)+"*"
  ].join("\n");
}

export async function finishAudit(env:Env,audit:Audit,status:number,payload:unknown,transport:typeof fetch) {
  const {user,event,action}=audit;
  const db=env.CONTROL_DB;
  if (!user || !event || !db || !action) return;
  const body=payload as Record<string,unknown>;
  const transaction=typeof body.transaction_id==="string" && action!=="receipt" ? body.transaction_id:null;
  const details:string[]=[];
  const reference=typeof body.order_id==="string"?body.order_id:null;
  for (const [field,label] of Object.entries({rewards_customer_id:"Customer",type:"Operation",amount_bdt:"BDT",previous_balance:"Before",
    points_change:"Change",current_balance:"After",points:"Points",discount_bdt:"Discount BDT",status:"State",error:"Reason"})) {
    const value=body[field];
    if (typeof value==="number" || typeof value==="string") details.push(label+" "+String(value));
  }
  const economic=!!transaction && (action.startsWith("purchases") || action.startsWith("redemptions"));
  const expiry=economic?null:new Date(Date.now()+(status>=400?30:7)*86400000).toISOString();
  const result=await db.batch([
    db.prepare("UPDATE api_events SET status=?,reference=?,detail=?,expires=? WHERE id=?")
      .bind(status,reference,details.join(" · ")+(audit.replay?" (retry)":""),expiry,event),
    db.prepare("INSERT OR IGNORE INTO api_receipts SELECT ?,? WHERE ?=1")
      .bind(user.owner,transaction,economic?1:0)
  ]);
  if (economic && user.receipts && result[1]?.meta.changes===1) {
    await notify(env,user,purchaseReceipt(body) ?? ["🔌 API transaction",action,reference,...details].join("\n"),transport);
  }
}
