import { apiError, asRecord } from "@/lib/api-response";
import { startPayment } from "@/lib/checkout-service";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { returnOrigin } from "@/lib/frontend-origin";
import { orderForUser } from "@/lib/order-access";
import { markPaid, OrderError, transact, type Row } from "@/lib/order-service";
import { paymentMode } from "@/lib/payments";

type Context = { params: Promise<{ id: string }> };

/**
 * Sem corpo: inicia o pagamento e devolve o endereço da Stripe (ou o modo simulado).
 * Com { simulate: "approved" | "declined" }: conclui a simulação, só no modo de teste.
 */
export async function POST(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const { order, role } = await orderForUser(request, id);
    if (role !== "buyer") throw new OrderError("Somente o comprador pode pagar este pedido.", 403);

    const text = await request.text();
    const simulate = text ? asRecord(JSON.parse(text))?.simulate : undefined;
    if (simulate === undefined) {
      return Response.json(await startPayment(
        realtimeDatabase, id, `${returnOrigin(request)}/#/buyer/order/${id}`));
    }

    if (paymentMode() !== "mock") throw new OrderError("A simulação de pagamento está desligada.", 403);
    if (order.status !== "pending") throw new OrderError("Este pedido não está mais aguardando pagamento.", 409);
    if (simulate === "approved") {
      if (await markPaid(realtimeDatabase, id, { provider: "mock", reference: null }) === "cancelled") {
        throw new OrderError("O pedido foi cancelado antes do pagamento.", 409);
      }
    } else if (simulate === "declined") {
      await transact(realtimeDatabase, `orders/${id}`, (current) => current.status === "pending"
        ? { ...current, payment: { ...(current.payment as Row), provider: "mock", status: "declined" }, updatedAt: Date.now() }
        : undefined);
    } else {
      return Response.json({ error: "Simulação inválida." }, { status: 400 });
    }
    return Response.json({ mode: "mock", url: null });
  } catch (error) {
    return apiError(error);
  }
}
