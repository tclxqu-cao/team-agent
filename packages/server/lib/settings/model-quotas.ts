import { createHash } from "node:crypto";
import type { ModelProfile } from "@agent/core";
import { z } from "zod";
import type { ModelQuotaMetric, ModelQuotaReading, ModelQuotaSource } from "@agent/shared/contracts/model-quota";
import { fetchMagpieModels, normalizeMagpieBaseUrl } from "./magpie-models";

type Quota = Omit<ModelQuotaReading, "profileId">;
type Failure = Exclude<Quota["status"], "ready" | "routing">;

class QuotaReadError extends Error {
  constructor(readonly status: Failure) { super(status); }
}

const numberFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const percentFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
function remainingShare(remaining: number, total: number): number | undefined {
  const share = remaining / total * 100;
  return share >= 0 && share <= 100 ? share : undefined;
}
const defaultOrigins: Record<string, string> = {
  anthropic: "https://api.anthropic.com",
  deepseek: "https://api.deepseek.com",
  openai: "https://api.openai.com",
};

function withoutQuota(status: Quota["status"]): Quota {
  return { status, sources: [] };
}

function failedQuota(error: unknown): Quota {
  return withoutQuota(error instanceof QuotaReadError ? error.status : "unavailable");
}

function apiOrigin(profile: ModelProfile): string | undefined {
  try {
    const url = new URL(profile.baseUrl.trim() || defaultOrigins[profile.provider]);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.origin;
  } catch { /* A profile can use a non-HTTP model provider. */ }
}

async function quotaJson(url: string, key: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    redirect: "error",
    cache: "no-store",
    signal,
  });
  if (response.status === 401 || response.status === 403) throw new QuotaReadError("restricted");
  if (response.status === 404 || response.status === 405) throw new QuotaReadError("unsupported");
  if (!response.ok) throw new QuotaReadError("unavailable");
  return response.json();
}

const magpieAccount = z.object({
  provider: z.string(), pin: z.string(), on: z.literal(true), models: z.array(z.string()),
});
const magpieWindow = z.object({
  name: z.string(), remaining: z.number().optional(), display: z.string().optional(),
  balance: z.number().optional(), unit: z.string().optional(), resetsAt: z.string().optional(),
  unlimited: z.boolean().optional(), text: z.boolean().optional(),
});
const magpieCard = z.object({
  provider: z.string(), pin: z.string(), plan: z.string().optional(),
  balance: z.string().optional(), error: z.string().optional(), readError: z.string().optional(),
  readAt: z.string().optional(), asOf: z.string().optional(), windows: z.array(z.unknown()).optional(),
});
const magpieList = z.object({ data: z.array(z.unknown()) });
const magpieBudget = z.object({
  period: z.string(), models: z.array(z.string()).optional(), reset: z.string().optional(), resetUnknown: z.boolean().optional(),
  tokenLimit: z.number().positive().optional(), tokensLeft: z.number().nonnegative().optional(),
  costLimit: z.number().positive().optional(), costLeft: z.number().nonnegative().optional(),
  usedPct: z.number().positive().optional(), accountUsed: z.number().nonnegative().optional(), accountUsedUnknown: z.boolean().optional(),
});

async function readMagpieBudgets(base: string, key: string, signal: AbortSignal) {
  const response = await quotaJson(`${base}/magpie/limit`, key, signal);
  const { limited, limits, limit } = z.object({ limited: z.boolean(), limits: z.array(z.unknown()).optional(), limit: z.unknown() }).parse(response);
  if (!limited) return [];
  return (limits ?? [limit]).flatMap(value => {
    const parsed = magpieBudget.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

function budgetSource(modelId: string, budgets: Awaited<ReturnType<typeof readMagpieBudgets>>): ModelQuotaSource | undefined {
  const metrics = budgets.flatMap<ModelQuotaMetric>(budget => {
    const scoped = Boolean(budget.models?.length);
    if (scoped && !budget.models?.some(pattern => pattern === modelId || (pattern.endsWith("/*") && modelId.startsWith(pattern.slice(0, -1))))) return [];
    const scope = scoped ? "模型" : "整把 Key";
    const resetsAt = budget.resetUnknown ? undefined : dateString(budget.reset);
    const rows: ModelQuotaMetric[] = [];
    if (budget.costLimit && budget.costLeft !== undefined) {
      rows.push({ label: `${scope}剩余金额`, value: `USD ${numberFormat.format(budget.costLeft)}`, resetsAt,
        remainingPercent: remainingShare(budget.costLeft, budget.costLimit) });
    }
    if (budget.tokenLimit && budget.tokensLeft !== undefined) {
      rows.push({ label: `${scope}剩余 Token`, value: numberFormat.format(budget.tokensLeft), resetsAt,
        remainingPercent: remainingShare(budget.tokensLeft, budget.tokenLimit) });
    }
    if (budget.usedPct && budget.accountUsed !== undefined && !budget.accountUsedUnknown) {
      rows.push({ label: `${scope}账户窗口`, value: `已用 ${percentFormat.format(budget.accountUsed)}% / 上限 ${budget.usedPct}%`, resetsAt });
    }
    return rows;
  });
  return metrics.length ? { name: "Magpie 网关 Key", status: "ready", metrics, readAt: new Date().toISOString() } : undefined;
}

async function readMagpie(base: string, key: string, refresh: boolean, signal: AbortSignal) {
  const quotaQuery = refresh ? "holds=0" : "kept=1&holds=0";
  const [models, accountPayload, quotaPayload] = await Promise.all([
    fetchMagpieModels(base, key, signal),
    quotaJson(`${base}/magpie/accounts?models=1`, key, signal),
    quotaJson(`${base}/magpie/quotas?${quotaQuery}`, key, signal),
  ]);
  const accounts = magpieList.parse(accountPayload).data.flatMap(value => {
    const parsed = magpieAccount.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
  const byPin = new Map<string, z.infer<typeof magpieCard>[]>();
  for (const value of magpieList.parse(quotaPayload).data) {
    const parsed = magpieCard.safeParse(value);
    if (!parsed.success) continue;
    const card = parsed.data;
    const matching = byPin.get(card.pin) ?? [];
    byPin.set(card.pin, [...matching, card]);
  }
  return { models: new Map(models.map(model => [model.id, model.providerId])), accounts, byPin };
}

function dateString(value: string | undefined) {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

function quotaText(value: string | undefined, apiKey: string) {
  const text = value?.trim();
  return text && !text.includes(apiKey) ? text.slice(0, 120) : undefined;
}

function windowMetric(raw: unknown, apiKey: string): ModelQuotaMetric[] {
  const parsed = magpieWindow.safeParse(raw);
  if (!parsed.success) return [];
  const { name, remaining, display, balance, unit, resetsAt, unlimited, text } = parsed.data;
  const label = quotaText(name, apiKey) ?? "额度";
  const shown = quotaText(display, apiKey);
  const remainingPercent = !unlimited && !text && balance === undefined && remaining !== undefined
    && remaining >= 0 && remaining <= 100 ? remaining : undefined;
  const value = unlimited ? "不限额" : text ? shown : balance !== undefined
    ? shown ?? `${numberFormat.format(balance)} ${quotaText(unit, apiKey) ?? ""}`.trim()
    : remainingPercent !== undefined ? `剩余 ${percentFormat.format(remainingPercent)}%` : shown;
  return value ? [{ label, value, resetsAt: dateString(resetsAt), remainingPercent }] : [];
}

function magpieQuota(modelId: string, snapshot: Awaited<ReturnType<typeof readMagpie>>, apiKey: string): Quota {
  const provider = snapshot.models.get(modelId);
  if (!provider || !modelId.startsWith(`${provider}/`)) return withoutQuota("unsupported");
  const shortModelId = modelId.slice(provider.length + 1);
  const accounts = snapshot.accounts.filter(account => account.provider === provider && account.models.includes(shortModelId));
  const sources = accounts.flatMap<ModelQuotaSource>((account, index) => {
    const name = accounts.length > 1 ? `来源 ${index + 1}` : "Magpie";
    const cards = snapshot.byPin.get(account.pin)?.filter(card => card.provider === provider) ?? [];
    if (!cards.length) return [{ name, status: "unsupported", metrics: [] }];
    return cards.map(card => {
      const balance = quotaText(card.balance, apiKey);
      const metrics = [
        ...(card.windows ?? []).flatMap(window => windowMetric(window, apiKey)),
        ...(balance ? [{ label: "余额", value: balance }] : []),
      ];
      const status = metrics.length ? (card.readError ? "stale" : "ready") : card.error || card.readError ? "unavailable" : "unsupported";
      const plan = quotaText(card.plan, apiKey);
      return { name: plan ? `${name} · ${plan}` : name, status, metrics, readAt: dateString(card.asOf ?? card.readAt) };
    });
  });
  const status = sources.some(source => source.metrics.length) ? "ready"
    : sources.some(source => source.status === "unavailable") ? "unavailable" : "unsupported";
  return { status, sources };
}

function quotaNumber(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

function valueAtField(value: unknown, field: string): unknown {
  for (const part of field.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function directQuota(name: string, metrics: ModelQuotaMetric[]): Quota {
  if (!metrics.length) return withoutQuota("unavailable");
  return { status: "ready", sources: [{ name, status: "ready", metrics, readAt: new Date().toISOString() }] };
}

async function readDirectQuota(profile: ModelProfile, origin: string, signal: AbortSignal): Promise<Quota> {
  const query = profile.balanceQuery;
  if (query) {
    const url = new URL(query.path, origin);
    if (url.origin !== origin || url.username || url.password) return withoutQuota("unsupported");
    const body = await quotaJson(url.href, profile.apiKey, signal);
    const raw = quotaNumber(valueAtField(body, query.field));
    const balance = raw === undefined ? NaN : raw / (query.divisor ?? 1);
    return directQuota("API 额度", Number.isFinite(balance)
      ? [{ label: "余额", value: `${numberFormat.format(balance)} ${query.unit ?? ""}`.trim() }] : []);
  }
  if (origin === "https://api.deepseek.com") {
    const body = await quotaJson(`${origin}/user/balance`, profile.apiKey, signal);
    const { balance_infos } = z.object({ balance_infos: z.array(z.object({
      currency: z.string().regex(/^[A-Z]{3}$/), total_balance: z.string(),
    })) }).parse(body);
    return directQuota("DeepSeek 账户", balance_infos.flatMap(({ currency, total_balance }) => {
      const balance = quotaNumber(total_balance);
      return balance === undefined ? [] : [{ label: "余额", value: `${currency} ${numberFormat.format(balance)}` }];
    }));
  }
  if (origin === "https://openrouter.ai") {
    const body = await quotaJson(`${origin}/api/v1/key`, profile.apiKey, signal);
    const { data } = z.object({ data: z.object({ limit: z.number().nullable(), limit_remaining: z.number().nullable() }) }).parse(body);
    const remaining = data.limit_remaining;
    return directQuota("OpenRouter API Key", remaining !== null
      ? [{ label: "剩余额度", value: `USD ${numberFormat.format(remaining)}`,
        remainingPercent: data.limit === null ? undefined : remainingShare(remaining, data.limit) }]
      : data.limit === null ? [{ label: "Key 限额", value: "未设置" }] : []);
  }
  return withoutQuota("unsupported");
}

/** Deduplicate requests made by models using the same endpoint, credentials and quota settings. */
export async function readModelQuotas(profiles: ModelProfile[], refresh: boolean, caller: AbortSignal): Promise<ModelQuotaReading[]> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(refresh ? 15_000 : 8_000)]);
  const magpie = new Map<string, { accounts?: ReturnType<typeof readMagpie>; budgets: ReturnType<typeof readMagpieBudgets> }>();
  const direct = new Map<string, Promise<Quota>>();
  async function read(profile: ModelProfile): Promise<Quota> {
    if (!profile.apiKey || profile.provider === "aihub") return withoutQuota("unsupported");
    const hash = createHash("sha256").update(profile.apiKey).digest("hex");
    if (profile.provider === "magpie") {
      const base = normalizeMagpieBaseUrl(profile.baseUrl);
      const key = JSON.stringify([base, hash]);
      let request = magpie.get(key);
      if (!request) {
        request = { budgets: readMagpieBudgets(base, profile.apiKey, signal).catch(() => []) };
        magpie.set(key, request);
      }
      const accounts = /^(group|auto)\//.test(profile.modelId) ? withoutQuota("routing") : await (
        request.accounts ??= readMagpie(base, profile.apiKey, refresh, signal)
      ).then(snapshot => magpieQuota(profile.modelId, snapshot, profile.apiKey)).catch(failedQuota);
      const budget = budgetSource(profile.modelId, await request.budgets);
      return budget ? { status: "ready", sources: [...accounts.sources, budget] } : accounts;
    }
    const origin = apiOrigin(profile);
    if (!origin) return withoutQuota("unsupported");
    const key = JSON.stringify([origin, hash, profile.balanceQuery]);
    let request = direct.get(key);
    if (!request) {
      request = readDirectQuota(profile, origin, signal);
      direct.set(key, request);
    }
    return request;
  }

  return Promise.all(profiles.map(async profile => ({ profileId: profile.id, ...await read(profile).catch(failedQuota) })));
}
