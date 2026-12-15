import { z } from "zod";
import { readCodexAccountQuotas } from "../../../../lib/settings/codex-account-quotas";
import { readModelQuotas } from "../../../../lib/settings/model-quotas";
import { sharedSettings } from "../../../../lib/settings/shared-settings";
import { checkSharedWrite } from "../../../../lib/settings/shared-write-request";

const inputSchema = z.object({
  profileIds: z.array(z.string().min(1)).max(100),
  refresh: z.boolean().optional(),
  includeCodex: z.boolean().optional(),
});

export async function POST(request: Request) {
  const rejected = checkSharedWrite(request);
  if (rejected) return rejected;
  const input = inputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: "请选择要查询额度的模型配置" }, { status: 400 });

  const ids = new Set(input.data.profileIds);
  const profiles = sharedSettings().read().profiles.filter(profile => ids.has(profile.id));
  const [readings, codex] = await Promise.all([
    readModelQuotas(profiles, input.data.refresh === true, request.signal),
    input.data.includeCodex ? readCodexAccountQuotas() : undefined,
  ]);
  return Response.json({ readings, codex }, { headers: { "cache-control": "no-store" } });
}
