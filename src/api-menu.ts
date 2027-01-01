import type { Env } from "./env";
import type { TelegramUpdate, InlineButton } from "./telegram/types";
import type { WorkflowContext } from "./workflows/context";
import { editOrSendFallback } from "./telegram/active-message";
import { formatDhakaDateTime as date } from "./utils/time";
import { escapeHtml as html } from "./utils/html";
import {
  registerOwner, ownerById, policy, scopes, list, ipv4, newKey, reveal, notify, type Owner
} from "./api-control";

type Rows=InlineButton[][];
const button=(text:string,action:string):InlineButton=>({text,callback_data:"api:"+action});
const viewKeyRow=(revision:number)=>[button("👁 View API key","view:"+String(revision))];
const back=(action:string)=>[button("⬅️ Back",action)];
const on=(value:number|boolean)=>value?"✅ ON":"❌ OFF";
const name=(u:{username:string|null;owner:string})=>u.username?"@"+html(u.username)+" · "+u.owner:u.owner;
const mask=(user:Owner)=>user.suffix?"••••"+user.suffix:"Not generated";
const pageOf=(value?:string)=>/^\d{1,5}$/.test(value ?? "")?Number(value):0;
const pages=(page:number,more:boolean,prefix:string)=>{
  const row:InlineButton[]=[];
  if (page) row.push(button("Previous",prefix+String(page-1)));
  if (more) row.push(button("Next",prefix+String(page+1)));
  return row.length?[row]:[];
};

async function change(db:D1Database,actor:string,user:Owner,revision:string|undefined,action:string,
  statement:D1PreparedStatement) {
  if (String(user.revision)!==revision) throw new Error("Stale control");
  await db.batch([statement,db.prepare("INSERT INTO api_guard VALUES(changes()=1)"),db.prepare("DELETE FROM api_guard"),
    db.prepare("INSERT INTO api_events(owner,username,action,status,created,detail) VALUES(?,?,?,200,?,?)")
      .bind(user.owner,user.username,action,new Date().toISOString(),"By "+actor)]);
}

interface Event {
  username:string|null; owner:string; action:string; status:number; created:string;
  reference:string|null; detail:string|null; ip:string|null;
}

const filters = new Map([
  ["all","1"],["earn","action='purchases'"],["redeem","action LIKE 'redemptions%'"],
  ["refund","action='purchases/reverse'"],["failed","status>=400"],["security","detail LIKE 'By %'"]
]);
async function logs(db:D1Database,filter:string,page:number,reference?:string) {
  const byOwner=/^\d+$/.test(filter);
  const day=/^\d{4}-\d\d-\d\d$/.test(filter);
  const where=reference?"reference=?":byOwner?"owner=?":day?"created>=? AND created<?":filters.get(filter) ?? "1";
  const start=day?Date.parse(filter+"T00:00:00+06:00"):0;
  const params=reference?[reference]:byOwner?[filter]:day?
    [new Date(start).toISOString(),new Date(start+86400000).toISOString()]:[];
  const {results}=await db.prepare(`SELECT * FROM api_events WHERE ${where} ORDER BY id DESC LIMIT 6 OFFSET ?`)
    .bind(...params,page*5).all<Event>();
  const lines=results.slice(0,5).map(row=>[
    `<b>${html(row.action)}</b> · ${row.status || "Pending"}`,name(row),
    row.reference?html(row.reference):"",row.detail?html(row.detail):"",row.ip ?? "",date(row.created)
  ].filter(Boolean).join("\n"));
  const rows:Rows=[
    ...(!reference?pages(page,results.length>5,"logs:"+filter+":"):[]),
    [button("All","logs:all"),button("Purchases","logs:earn"),button("Redemptions","logs:redeem")],
    [button("Reversals","logs:refund"),button("Failed","logs:failed"),button("Security","logs:security")],
    back(byOwner?"user:"+filter:"settings")
  ];
  return {text:"📜 <b>API Activity Logs</b> · "+(reference?"Reference":filter)+
    "\n/apilog ORDER-ID or /apiday YYYY-MM-DD (Dhaka)\n\n"+(lines.join("\n\n")||"No matching activity."),rows};
}

export async function apiMenu(env:Env,context:WorkflowContext,update:TelegramUpdate,transport:typeof fetch,execution?:ExecutionContext) {
  if (update.kind==="non_text_message") return false;
  const cb=update.kind==="callback"?update.callbackQuery:null;
  const from=update.kind==="message"?update.message.from:update.callbackQuery.from;
  const chat=update.kind==="message"?update.message.chat.id:cb?.message?.chat.id;
  const id=String(from.id);
  const admin=id===env.ADMIN_TELEGRAM_ID;
  const message=update.kind==="message"?update.message.text.trim():"";
  const [command,arg,extra]=message.split(/\s+/);
  const commands:Record<string,string>={"/api":"home","/apisettings":"settings","/apiip":"addip",
    "/apiapprove":"approve","/apilog":"search","/apiquota":"quota","/apiday":"day"};
  if (!admin && env.API_MEMBERS_ENABLED!=="true") return false;
  const data=cb?.data.startsWith("api:")?cb.data.slice(4):
    command && Object.hasOwn(commands,command)?commands[command]:!admin && command==="/start"?"home":undefined;
  if (!data) return false;
  if (cb) await context.telegram.answerCallbackQuery(cb.id);
  if (chat!==from.id || (cb && !cb.message)) return true;
  const show=async(text:string,rows:Rows=[])=>{
    await editOrSendFallback(context.telegram,{chatId:chat,messageId:cb?.message?.message_id ?? null},text,{inline_keyboard:rows});
    return true;
  };
  const db=env.CONTROL_DB;
  if (!db) return show(admin?"API management database is not configured.":"Access unavailable.");
  try {
    if (admin && !await ownerById(db,id)) await registerOwner(env,db,id);
    const me=await ownerById(db,id);
    if (!me) return await show("This private bot is restricted to approved accounts.");
    if (me.username!==(from.username ?? null)) {
      await db.prepare("UPDATE api_users SET username=? WHERE owner=?").bind(from.username ?? null,id).run();
      me.username=from.username ?? null;
    }
    const global=await policy(db);
    const [op,target,rev,option]=data.split(":");
    const ownBack=[back("home")];
    const settingsBack=[back("settings")];
    const r=String(me.revision);
    const ips=list(me.ips);
    const ownUpdate=async(action:string,assignment:string,...params:(string|number)[])=>{
      await change(db,id,me,target,action,db.prepare(`UPDATE api_users SET ${assignment},revision=revision+1
        WHERE owner=? AND revision=? AND suspended=0`).bind(...params,id,me.revision));
    };
    if (op==="home") {
      const rows:Rows=[];
      if (!me.suspended) {
        if (me.digest) rows.push([button(me.enabled?"⛔ Disable API":"✅ Enable API","toggle:"+r)]);
        rows.push([button(me.digest?"🔑 Regenerate API key":"🔑 Generate API key","rotate:"+r)]);
        if (me.digest) rows.push(viewKeyRow(me.revision));
        rows.push([button("📍 IP address config","ips")],
          [button(me.receipts?"🔕 Disable notifications":"🔔 Enable notifications","receipts:"+r)]);
      }
      if (admin) rows.push([{text:"⬅️ Back to Dashboard",callback_data:"dashboard"}]);
      const service=env.REWARDS_API_ENABLED!=="true"?"Offline":me.suspended || (!admin && !global.enabled)
        ?"Suspended by administrator":!me.enabled?"Disabled":"Active";
      return await show(`🔌 <b>API Access</b>

Eligibility: ${me.suspended?"Suspended":"✅ Eligible for API"}
Rule:

API enabled: ${on(me.enabled)}
Service status: ${service}
Key: ${mask(me)}
IP allowlist: ${ips.length}/3 IPv4 listed
Telegram receipts: ${on(me.receipts)}`,rows);
    }
    if (op==="ips") {
      const rows=ips.map((ip,i)=>[button("Remove "+ip,`remove:${r}:${i}`)]);
      return await show("📍 <b>IP address config</b>\n\n"+(ips.join("\n")||"No IP restriction.")+
        "\n\nAdd an address with /apiip 192.0.2.1\nRemoving the last address allows all IPs.",[...rows,...ownBack]);
    }
    if (op==="addip" && !cb) {
      if (!arg || extra || !ipv4(arg) || ips.includes(arg) || ips.length>=3) {
        return await show("Enter one unique IPv4 address. Maximum 3.",[back("ips")]);
      }
      return await show("Allow "+arg+"? Only listed IPs will be accepted.",[[button("Confirm",`add:${r}:${arg}`)],back("ips")]);
    }
    if (op==="remove" && rev && ips[Number(rev)]) {
      return await show("Remove "+(ips[Number(rev)] ?? "")+"?"+(ips.length===1?" All IPs will be allowed.":""),
        [[button("Confirm removal",`drop:${target ?? ""}:${rev}`)],back("ips")]);
    }
    if ((op==="add" || op==="drop") && rev) {
      if (op==="add" && ipv4(rev) && ips.length<3 && !ips.includes(rev)) ips.push(rev);
      else if (op==="drop" && /^[012]$/.test(rev) && ips[Number(rev)]) ips.splice(Number(rev),1);
      else return await show("Invalid IP change.",ownBack);
      await ownUpdate("IP allowlist changed","ips=?",JSON.stringify(ips));
      return await show("IP allowlist updated.",[back("ips")]);
    }
    if (op==="rotate") {
      return await show(me.digest?"Replace your key? The old key will stop working immediately.":"Generate your personal API key?",
        [[button("Confirm generation","generate:"+(target ?? ""))],...ownBack]);
    }
    if (op==="generate") {
      const key=await newKey(env,id);
      await ownUpdate(me.digest?"Key regenerated":"Key generated","digest=?,sealed=?,suffix=?,enabled=CASE WHEN digest IS NULL THEN 1 ELSE enabled END",
        key.digest,key.sealed,key.suffix);
      return await show("🔑 Key generated · ••••"+key.suffix+"\nUse View API key to copy it privately.",
        [viewKeyRow(me.revision+1),...ownBack]);
    }
    if (op==="view" && me.digest && !me.suspended && r===target) {
      const token=await reveal(env,me);
      await db.prepare("INSERT INTO api_events(owner,username,action,status,created,detail) VALUES(?,?,'Key viewed',200,?,?)")
        .bind(id,me.username,new Date().toISOString(),"By "+id).run();
      const sent=await context.telegram.sendMessage(chat,"🔑 <b>Private API key</b>\n<code>"+token+
        "</code>\nKeep this secret. Delete this message after copying.");
      if (execution) execution.waitUntil(new Promise<void>(resolve=>setTimeout(resolve,15000))
        .then(()=>context.telegram.deleteMessage(chat,sent.messageId))
        .catch(()=>console.warn("API key message removal failed")));
      return true;
    }
    if (op==="toggle" && me.digest) {
      await ownUpdate(me.enabled?"API disabled":"API enabled","enabled=1-enabled");
      return await show(me.enabled?"API disabled. Key preserved.":"API enabled.",ownBack);
    }
    if (op==="receipts") {
      await ownUpdate("Notification preference changed","receipts=1-receipts");
      return await show("Transaction notifications "+on(!me.receipts),ownBack);
    }
    if (!admin) return await show("Administrator access required.",ownBack);
    if (op==="approve" && !cb && arg && !extra) {
      await registerOwner(env,db,arg);
      return await show("Account approved for its assigned database.",[back("user:"+arg)]);
    }
    if (op==="quota" && !cb && arg && extra && /^\d{1,4}$/.test(extra) && Number(extra)>0 && Number(extra)<=1200) {
      const user=await ownerById(db,arg);
      if (!user) return await show("Unknown user.",settingsBack);
      await change(db,id,user,String(user.revision),"Quota changed to "+extra,db.prepare(
        "UPDATE api_users SET quota=?,revision=revision+1 WHERE owner=? AND revision=?").bind(Number(extra),arg,user.revision));
      return await show("Request limit updated.",[back("user:"+arg)]);
    }
    if (op==="settings" || op==="stats") {
      const stats=await db.prepare(`SELECT count(*) total, sum(enabled=1 AND suspended=0) active,
        sum(suspended) blocked FROM api_users`).first<{total:number;active:number;blocked:number}>();
      const events=await db.prepare(`SELECT count(*) total,coalesce(sum(status>=400),0) failed,
        coalesce(sum(status=0),0) pending FROM api_events WHERE created>=? AND (detail IS NULL OR detail NOT LIKE 'By %')`)
        .bind(new Date(Date.now()-86400000).toISOString()).first<{total:number;failed:number;pending:number}>();
      if (!stats || !events) throw new Error("Stats unavailable");
      return await show(`⚙️ <b>API Settings</b>

API service: ${on(env.REWARDS_API_ENABLED==="true")}
Member access: ${on(env.API_MEMBERS_ENABLED==="true")}
Global member switch: ${on(global.enabled)}
Your admin key is exempt from the member switch.

Users: ${stats.total} · Enabled: ${stats.active}
Disabled: ${stats.total-stats.active-stats.blocked} · Suspended: ${stats.blocked}

Last 24 hours · ${events.total} requests
Successful: ${events.total-events.failed-events.pending} · Failed: ${events.failed} · Pending: ${events.pending}`,[
        [button(global.enabled?"⛔ Pause all member APIs":"✅ Resume member APIs","pause:"+String(global.revision))],
        [button("👥 Users & permissions","users:0")],[button("📜 API Activity Logs","logs:all")],
        [button("📊 Refresh statistics","stats")],[{text:"⬅️ Back to Dashboard",callback_data:"dashboard"}]
      ]);
    }
    if (op==="pause") {
      return await show(global.enabled?"Pause member API calls? Keys and preferences will be preserved.":"Restore access for enabled members?",
        [[button("Confirm","global:"+(target ?? ""))],...settingsBack]);
    }
    if (op==="global") {
      if (target!==String(global.revision)) return await show("Settings changed. Refresh first.",settingsBack);
      await db.batch([db.prepare("UPDATE api_policy SET enabled=1-enabled,revision=revision+1 WHERE id=1 AND revision=?")
        .bind(global.revision),db.prepare("INSERT INTO api_guard VALUES(changes()=1)"),db.prepare("DELETE FROM api_guard"),
      db.prepare("INSERT INTO api_events(owner,username,action,status,created,detail) VALUES(?,?,?,200,?,?)")
        .bind(id,me.username,global.enabled?"Members paused":"Members resumed",new Date().toISOString(),"By "+id)]);
      return await show(global.enabled?"Member APIs paused. Keys preserved.":"Member switch enabled.",settingsBack);
    }

    if (op==="day" && !cb) {
      if (!arg || !/^\d{4}-\d\d-\d\d$/.test(arg) || !Number.isFinite(Date.parse(arg)) ||
        !new Date(arg).toISOString().startsWith(arg)) return await show("Use /apiday YYYY-MM-DD",settingsBack);
      const page=await logs(db,arg,0);
      return await show(page.text,page.rows);
    }
    if (op==="logs" || op==="search") {
      if (op==="search" && (!arg || !/^[\w.:-]{1,128}$/.test(arg))) return await show("Use /apilog ORDER-ID",settingsBack);
      const page=await logs(db,target ?? "all",pageOf(rev),op==="search"?arg:undefined);
      return await show(page.text,page.rows);
    }
    if (op==="users") {
      const page=pageOf(target);
      const users=await db.prepare("SELECT * FROM api_users ORDER BY owner LIMIT 7 OFFSET ?").bind(page*6).all<Owner>();
      return await show("👥 API users · Page "+String(page+1)+"\nApprove a provisioned account with /apiapprove ID",[
        ...users.results.slice(0,6).map(u=>[button((u.suspended?"🔴 ":u.enabled?"🟢 ":"⚪ ")+name(u),"user:"+u.owner)]),
        ...pages(page,users.results.length>6,"users:"),...settingsBack]);
    }
    if (!target || !/^\d+$/.test(target)) return await show("Choose a user.",settingsBack);
    const user=await ownerById(db,target);
    if (!user) return await show("Unknown user.",settingsBack);
    const detailBack=[back("user:"+target)];
    const permissions=list(user.scopes);
    const suffix=target+":"+String(user.revision);
    if (op==="user") {
      const rows:Rows=[[button("Activity","logs:"+target)],[button("Permissions","permissions:"+target)]];
      if (target!==id) rows.push([button(user.suspended?"Restore access":"Suspend access","suspend:"+suffix)]);
      if (user.digest) rows.push([button("Revoke key","revoke:"+suffix)]);
      const count=await db.prepare(`SELECT COUNT(*) AS n FROM api_events WHERE owner=? AND created>=?
        AND (detail IS NULL OR detail NOT LIKE 'By %')`).bind(target,new Date(Date.now()-86400000).toISOString()).first<number>("n");
      return await show(`👤 ${name(user)}
Requests (24h): ${count ?? 0}
Key: ${mask(user)}
Enabled: ${on(user.enabled)} · Suspended: ${on(user.suspended)}
Allowed IPs: ${list(user.ips).join(", ")||"Any"}
Created: ${date(user.created)}
Last activity: ${user.last_used?date(user.last_used):"None"}
Requests/minute: ${user.quota}
Change with /apiquota ${target} 120`,[...rows,back("users:0")]);
    }
    if (op==="permissions") {
      return await show("Permissions · "+name(user),[
        ...scopes.map((scope,i)=>[button((permissions.includes(scope)?"✅ ":"❌ ")+scope,"scope:"+suffix+":"+(scope==="customer:email"?"email":String(i)))]),
        ...detailBack]);
    }
    if (op==="scope" && option) {
      // Old numeric button 2 granted customer creation. Never repurpose it for email access.
      const scope=option==="email"?"customer:email":Number(option)===2?undefined:scopes[Number(option)];
      if (!scope) throw new Error("Unknown scope");
      const enabled=permissions.includes(scope);
      const updated=enabled?permissions.filter(p=>p!==scope):[...permissions,scope];
      await change(db,id,user,rev,(enabled?"Removed ":"Granted ")+scope,db.prepare(
        "UPDATE api_users SET scopes=?,revision=revision+1 WHERE owner=? AND revision=?")
        .bind(JSON.stringify(updated),target,user.revision));
      return await show("Updated "+scope,[back("permissions:"+target)]);
    }
    if (op==="revoke" || op==="suspend") {
      if (rev!==String(user.revision)) return await show("Settings changed.",detailBack);
      return await show((op==="revoke"?"Permanently revoke the key for ":user.suspended?"Restore access for ":"Suspend access for ")+name(user)+"?",
        [[button("Confirm","do"+op+":"+suffix)],...detailBack]);
    }
    if (op==="dorevoke" || (op==="dosuspend" && target!==id)) {
      const revoke=op==="dorevoke";
      const action=revoke?"Key revoked":user.suspended?"Access restored":"Access suspended";
      const fields=revoke?"digest=NULL,sealed=NULL,suffix=NULL,enabled=0":"suspended=1-suspended";
      await change(db,id,user,rev,action,db.prepare(`UPDATE api_users SET ${fields},revision=revision+1
        WHERE owner=? AND revision=?`).bind(target,user.revision));
      if (target!==id) await notify(env,user,"🔐 API security · "+action,transport);
      return await show(action,detailBack);
    }
    return await show("Open API Settings to continue.",settingsBack);
  } catch {
    return show("Could not complete this action. Refresh the menu and check the configuration.",[back("home")]);
  }
}
