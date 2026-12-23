import { hostedMemoryExtraction } from "../../../../lib/memory/hosted-extraction";
import { todoOwner, todoHttpError } from "../../../../lib/todo/todo-http";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    todoOwner(request);
    hostedMemoryExtraction();
    return Response.json({ ok: true });
  } catch (error) { return todoHttpError(error); }
}
