import { apiError, asRecord } from "@/lib/api-response";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { orderForUser } from "@/lib/order-access";
import { readChat, sendMessage } from "@/lib/order-chat";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const asAdmin = new URL(request.url).searchParams.get("asAdmin") === "true";
    const { order, role } = await orderForUser(request, id, asAdmin);
    const items = await readChat(realtimeDatabase, id, role);
    return Response.json({ items, role, status: order.status, dispute: order.dispute ?? null });
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const body = asRecord(await request.json());
    const { order, role, uid } = await orderForUser(request, id, body?.asAdmin === true);
    const item = await sendMessage(realtimeDatabase, id, order, { uid, role }, body?.text);
    return Response.json({ item }, { status: 201 });
  } catch (error) {
    return apiError(error);
  }
}
