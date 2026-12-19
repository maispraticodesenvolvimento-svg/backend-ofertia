import { apiError } from "@/lib/api-response";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { publicReputation } from "@/lib/reputation";
import { validFirebaseKey } from "@/lib/shipping-rules";

type Context = { params: Promise<{ id: string }> };

/** Pública: qualquer visitante pode conferir a reputação antes de negociar. */
export async function GET(_request: Request, context: Context) {
  try {
    const { id } = await context.params;
    if (!validFirebaseKey(id)) return Response.json({ error: "Usuário inválido." }, { status: 400 });
    return Response.json(await publicReputation(realtimeDatabase, id));
  } catch (error) {
    return apiError(error);
  }
}
