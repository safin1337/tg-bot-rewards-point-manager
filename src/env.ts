export interface Env {
  CONTROL_DB?: D1Database;
  MANAGED_API?: string;
  API_KEY_ENCRYPTION_SECRET?: string;
  API_MEMBERS_ENABLED?: string;
  [binding: `TENANT_${string}`]: D1Database | undefined;
  REWARDS_API_ENABLED?: string;
  REWARDS_CLIENTS?: string;
  REWARDS_LINK_CLIENT?: string;
  DB: D1Database;
  BOT_TOKEN: string;
  ADMIN_TELEGRAM_ID: string;
  WEBHOOK_SECRET: string;
  PUBLIC_WORKER_URL?: string;
  CONVERSATION_STATE_TTL_MINUTES?: string;
  EXPORT_MAX_ROWS?: string;
  EXPORT_MAX_BYTES?: string;
}

export interface AppConfig {
  linkClient?: string;
  botToken: string;
  adminTelegramId: string;
  webhookSecret: string;
  stateTtlMinutes: number;
  exportMaxRows: number;
  exportMaxBytes: number;
}

const positiveInteger = (value: string | undefined, fallback: number, maximum: number): number => {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= maximum ? parsed : fallback;
};

function linkClient(env: Env): string | undefined {
  if (env.REWARDS_API_ENABLED !== "true" || !env.REWARDS_CLIENTS) return;
  try {
    const entries: unknown = JSON.parse(env.REWARDS_CLIENTS);
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
    const clients = new Set<string>();
    for (const [digest, value] of Object.entries(entries as Record<string, unknown>)) {
      if (!/^[a-f0-9]{64}$/.test(digest) || !value || typeof value !== "object") continue;
      if ("client" in value && typeof value.client === "string" && /^[\w-][\w.:-]{0,127}$/.test(value.client)
        && "scopes" in value && Array.isArray(value.scopes) && value.scopes.includes("customer:link")) {
        clients.add(value.client);
      }
    }
    if (env.REWARDS_LINK_CLIENT) return clients.has(env.REWARDS_LINK_CLIENT) ? env.REWARDS_LINK_CLIENT : undefined;
    return clients.size === 1 ? [...clients][0] : undefined;
  } catch {
    return;
  }
}

export const readConfig = (env: Env): AppConfig => {
  if (!env.BOT_TOKEN || !env.ADMIN_TELEGRAM_ID || !env.WEBHOOK_SECRET) {
    throw new Error("Required service configuration is missing.");
  }
  if (!/^[1-9]\d*$/.test(env.ADMIN_TELEGRAM_ID)) {
    throw new Error("Administrator configuration is invalid.");
  }
  const client = env.CONTROL_DB || env.MANAGED_API === "true"
    ? (env.REWARDS_API_ENABLED === "true" ? env.REWARDS_LINK_CLIENT ?? "owner" : undefined)
    : linkClient(env);
  return {
    ...(client ? {linkClient: client} : {}),
    botToken: env.BOT_TOKEN,
    adminTelegramId: env.ADMIN_TELEGRAM_ID,
    webhookSecret: env.WEBHOOK_SECRET,
    stateTtlMinutes: positiveInteger(env.CONVERSATION_STATE_TTL_MINUTES, 30, 1440),
    exportMaxRows: positiveInteger(env.EXPORT_MAX_ROWS, 10_000, 100_000),
    exportMaxBytes: positiveInteger(env.EXPORT_MAX_BYTES, 8_000_000, 45_000_000)
  };
};
