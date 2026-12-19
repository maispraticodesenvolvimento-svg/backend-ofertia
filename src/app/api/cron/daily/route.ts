import { apiError } from "@/lib/api-response";
import { releaseExpiredOrders } from "@/lib/checkout-service";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { notifyAdmins } from "@/lib/notifications";
import { SOLD_STATUSES, type Row } from "@/lib/order-service";

/** Rotina diária da Vercel: libera reservas vencidas e envia o resumo aos admins. */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return Response.json({ error: "Rotina não configurada." }, { status: 503 });
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "Não autorizado." }, { status: 401 });
  }
  try {
    await releaseExpiredOrders(realtimeDatabase);
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const orders = Object.values((await realtimeDatabase.ref("orders").get()).val() ?? {}) as Row[];
    const paid = orders.filter((order) => SOLD_STATUSES.includes(String(order.status)) && Number(order.paidAt) >= since);
    const total = paid.reduce((sum, order) => sum + Number(order.total ?? 0), 0);
    await notifyAdmins(realtimeDatabase, "dailySummary", {
      title: "Resumo do dia",
      body: `${paid.length} pedido(s) pago(s) nas últimas 24 horas, somando R$ ${total.toFixed(2).replace(".", ",")}.`,
      link: "/admin/reports",
    });
    return Response.json({ ok: true });
  } catch (error) {
    return apiError(error);
  }
}
