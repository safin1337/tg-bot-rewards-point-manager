// Local emulation is the default. Remote creation requires an explicit flag.
// Never deploy the Worker, change the existing DB binding, or set credentials here.
import {spawnSync} from "node:child_process";
import {existsSync,readFileSync,writeFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {parseConfigFileTextToJson} from "typescript";

const [raw,mode="--local",...extra]=process.argv.slice(2);
const target=String(raw ?? "");
const management=target==="management";
if (extra.length || !["--local","--create-remote"].includes(mode)
  || (!management && (!/^[1-9]\d{0,15}$/.test(target) || !Number.isSafeInteger(Number(target))))) {
  throw new Error("Usage: node scripts/provision-api.mjs management|TELEGRAM_ID [--local|--create-remote]");
}
const remote=mode==="--create-remote";
const config=remote?"wrangler.managed.jsonc":"wrangler.managed-local.jsonc";
const binding=management?"CONTROL_DB":"TENANT_"+target;
const name=management?"rewards-management":"rewards-user-"+target;
function read(file) {
  const output=parseConfigFileTextToJson(file,readFileSync(file,"utf8"));
  if (output.error || !Array.isArray(output.config?.d1_databases)) throw new Error("Invalid configuration");
  return output.config;
}
function save(value) {
  writeFileSync(config,JSON.stringify(value,null,2)+"\n");
}
function wrangler(...args) {
  const result=spawnSync(process.execPath,["node_modules/wrangler/bin/wrangler.js","d1",...args,"--config",config],
    {stdio:"inherit",shell:false});
  if(result.status!==0) throw new Error("Wrangler could not complete setup. Check the generated configuration.");
}
const base=read("wrangler.jsonc");
if (!existsSync(config)) {
  if(!management) throw new Error("Provision management first.");
  base.vars.MANAGED_API="true";
  base.vars.API_MEMBERS_ENABLED="false";
  if(!remote) base.name="rewards-local-only";
  save(base);
}
let settings=read(config);
function current() {return settings.d1_databases.find(row=>row.binding===binding);}
function validate() {
  const databases=settings.d1_databases;
  if(settings.vars.MANAGED_API!=="true" || databases.find(row=>row.binding==="DB")?.database_id
    !==base.d1_databases.find(row=>row.binding==="DB")?.database_id ||
    new Set(databases.map(row=>row.database_id)).size!==databases.length ||
    new Set(databases.map(row=>row.binding)).size!==databases.length ||
    new Set(databases.map(row=>row.database_name)).size!==databases.length ||
    databases.some(row=>!row.database_id || !row.database_name) ||
    (!management && !databases.some(row=>row.binding==="CONTROL_DB"))) throw new Error("Unsafe database assignments");
}
validate();
if(!current()) {
  if(remote) {
    wrangler("create",name,"--binding",binding,"--update-config");
    settings=read(config);
  } else {
    settings.d1_databases.push({binding,database_name:name,database_id:randomUUID()});
  }
}
validate();
const row=current();
if(row?.database_name!==name) throw new Error("Database name does not match the requested assignment.");
row.migrations_dir=management?"management/migrations":"migrations";
save(settings);
const location=remote?"--remote":"--local";
wrangler("migrations","apply",binding,location);
if(!management) {
  // Identity is immutable. Reprovisioning another owner against this DB must fail.
  wrangler("execute",binding,location,"--command",
    "CREATE TABLE IF NOT EXISTS tenant_identity(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL);"+
    "INSERT INTO tenant_identity SELECT 1,'"+target+"' WHERE NOT EXISTS(SELECT 1 FROM tenant_identity WHERE id=1 AND owner='"+target+"');");
}
console.log("Prepared "+binding+" in "+config+". No Worker deployed.");
