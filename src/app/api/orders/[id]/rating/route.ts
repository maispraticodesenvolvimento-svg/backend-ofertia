import { apiError, asRecord } from "@/lib/api-response";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { orderForUser } from "@/lib/order-access";
import { rateOrder } from "@/lib/reputation";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const body = asRecord(await request.json());
    const { order, role, uid } = await orderForUser(request, id);
    await rateOrder(realtimeDatabase, id, order, { uid, role }, body?.stars, body?.comment);
    return Response.json({ ok: true }, { status: 201 });
  } catch (error) {
    return apiError(error);
  }
}
