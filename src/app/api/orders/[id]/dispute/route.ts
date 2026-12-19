import { apiError, asRecord } from "@/lib/api-response";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { orderForUser } from "@/lib/order-access";
import { openDispute, resolveDispute } from "@/lib/order-chat";

type Context = { params: Promise<{ id: string }> };

/** Abre a reclamação. */
export async function POST(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const body = asRecord(await request.json());
    const { role, uid } = await orderForUser(request, id);
    await openDispute(realtimeDatabase, id, { uid, role }, body?.reason, body?.description);
    return Response.json({ ok: true }, { status: 201 });
  } catch (error) {
    return apiError(error);
  }
}

/** Encerra a reclamação. */
export async function PATCH(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const body = asRecord(await request.json());
    const { role, uid } = await orderForUser(request, id, body?.asAdmin === true);
    await resolveDispute(realtimeDatabase, id, { uid, role });
    return Response.json({ ok: true });
  } catch (error) {
    return apiError(error);
  }
}
