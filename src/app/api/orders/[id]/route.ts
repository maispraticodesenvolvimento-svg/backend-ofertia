import { apiError, asRecord } from "@/lib/api-response";
import { cancelUnpaid, refundOrder, syncPayment } from "@/lib/checkout-service";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { orderForUser } from "@/lib/order-access";
import { advanceOrder, OrderError, orderView } from "@/lib/order-service";
import { paymentMode } from "@/lib/payments";
import { orderReputation } from "@/lib/reputation";
import { requireAdmin } from "@/lib/require-user";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    let { order, role } = await orderForUser(request, id);
    if (new URL(request.url).searchParams.get("sync") === "true") {
      try {
        await syncPayment(realtimeDatabase, id);
        ({ order, role } = await orderForUser(request, id));
      } catch (error) {
        console.error(`Pagamento do pedido ${id} não sincronizado:`, error);
      }
    }
    return Response.json({
      item: orderView(id, order, role),
      role,
      paymentMode: paymentMode(),
      ...await orderReputation(realtimeDatabase, id, order, role),
    });
  } catch (error) {
    return apiError(error);
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const body = asRecord(await request.json());
    let { order, role } = await orderForUser(request, id);
    // No painel, um admin que também é parte do pedido age como admin.
    if (body?.asAdmin === true) {
      await requireAdmin(request);
      role = "admin";
    }

    if (body?.action === "cancel") {
      if (role === "seller") throw new OrderError("Fale com o suporte para cancelar uma venda.", 403);
      if (order.status === "pending") {
        await cancelUnpaid(realtimeDatabase, id, role === "admin" ? "Cancelado pela plataforma." : "Cancelado pelo comprador.");
      } else if (role === "admin") {
        await refundOrder(realtimeDatabase, id, "Cancelado pela plataforma.");
      } else {
        throw new OrderError("Este pedido já foi pago. Fale com o suporte para cancelar.", 409);
      }
    } else if (body?.action === "ship" || body?.action === "deliver") {
      const tracking = typeof body.trackingCode === "string" ? body.trackingCode.trim().slice(0, 60) : undefined;
      await advanceOrder(realtimeDatabase, id, role, body.action, tracking);
    } else {
      return Response.json({ error: "Ação inválida." }, { status: 400 });
    }

    ({ order } = await orderForUser(request, id));
    return Response.json({ item: orderView(id, order, role), role });
  } catch (error) {
    return apiError(error);
  }
}
