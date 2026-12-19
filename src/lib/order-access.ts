import { realtimeDatabase } from "@/lib/firebase-admin";
import { OrderError, type OrderRole, type Row } from "@/lib/order-service";
import { requireAdmin, requireUser } from "@/lib/require-user";
import { validFirebaseKey } from "@/lib/shipping-rules";

/** Carrega o pedido e o papel de quem pede. Quem não participa recebe 404. */
export async function orderForUser(
  request: Request,
  id: string,
  asAdmin = false,
): Promise<{ order: Row; role: OrderRole; uid: string }> {
  const user = await requireUser(request);
  const order = validFirebaseKey(id)
    ? (await realtimeDatabase.ref(`orders/${id}`).get()).val() as Row | null
    : null;
  const { uid } = user;
  // No painel, um admin que também é parte do pedido age como admin.
  if (!asAdmin && order?.customerUid === uid) return { order: order as Row, role: "buyer", uid };
  if (!asAdmin && order?.sellerUid === uid) return { order: order as Row, role: "seller", uid };
  if (order) {
    try {
      await requireAdmin(request);
      return { order, role: "admin", uid };
    } catch {
      // Mesma resposta de um pedido inexistente.
    }
  }
  throw new OrderError("Pedido não encontrado.", 404);
}
