import { fetchMagpieModels, resolveMagpieConnection, selectMagpieProfiles } from "../../../../../lib/settings/magpie-models";
import { SettingsValidationError, sharedSettings } from "../../../../../lib/settings/shared-settings";
import { checkSharedWrite } from "../../../../../lib/settings/shared-write-request";

async function handle(request: Request, save: boolean) {
  const rejected = checkSharedWrite(request);
  if (rejected) return rejected;
  try {
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new SettingsValidationError("Magpie 配置无效");
    const service = sharedSettings();
    const settings = service.read();
    if (save && input.revision !== undefined && input.revision !== settings.revision) {
      throw new SettingsValidationError("设置已被另一端修改，请重新加载后保存", 409);
    }
    const connection = resolveMagpieConnection(input, settings);
    const models = await fetchMagpieModels(connection.baseUrl, connection.apiKey, request.signal);
    if (save) {
      service.save(selectMagpieProfiles(input, connection, models, settings));
      return new Response(null, { status: 204 });
    }
    return Response.json(
      { models: models.map(({ id, name }) => ({ id, name })) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return error instanceof SettingsValidationError
      ? Response.json({ error: error.message }, { status: error.status })
      : Response.json({ error: "Magpie 模型配置处理失败" }, { status: 500 });
  }
}

export function POST(request: Request) { return handle(request, false); }
export function PATCH(request: Request) { return handle(request, true); }
