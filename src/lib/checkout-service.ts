import type { Database } from "firebase-admin/database";
import type Stripe from "stripe";
import { cancelOrder, markPaid, OrderError, transact, type Row } from "./order-service";
import { cents, createCheckoutSession, paymentIntentId, paymentMode, stripeClient } from "./payments";

async function readOrder(db: Database, orderId: string): Promise<Row> {
  const order = (await db.ref(`orders/${orderId}`).get()).val() as Row | null;
  if (!order) throw new OrderError("Pedido não encontrado.", 404);
  return order;
}

const paymentOf = (order: Row) => (order.payment ?? {}) as Row;

/** Aplica ao pedido o estado de uma sessão da Stripe. Seguro para repetir. */
export async function applySession(
  db: Database,
  session: Stripe.Checkout.Session,
  stripe: Stripe = stripeClient(),
  failed = false,
): Promise<void> {
  const orderId = session.metadata?.orderId;
  if (!orderId) return;
  const order = await readOrder(db, orderId);

  if (session.payment_status === "paid") {
    if (session.amount_total !== cents(order.total) || session.currency !== "brl") {
      throw new Error(`Valor pago não confere com o pedido ${orderId}.`);
    }
    const reference = paymentIntentId(session);
    const result = await markPaid(db, orderId, { provider: "stripe", reference });
    // Pago depois do cancelamento, ou pago duas vezes em sessões diferentes: devolve o dinheiro.
    const paidReference = result === "already" ? paymentOf(await readOrder(db, orderId)).reference : reference;
    if (reference && (result === "cancelled" || paidReference !== reference)) {
      await stripe.refunds.create({ payment_intent: reference }, { idempotencyKey: `late-refund-${reference}` });
      if (result === "cancelled") {
        await db.ref(`orders/${orderId}/payment`).update({ provider: "stripe", reference, status: "refunded" });
      }
    }
    return;
  }

  if (paymentOf(order).sessionId !== session.id) return;
  if (failed || session.status === "expired") {
    await cancelOrder(db, orderId, {
      from: ["pending"],
      reason: failed ? "O pagamento não foi concluído." : "O prazo para pagamento terminou.",
    });
  } else if (session.status === "complete") {
    // Boleto emitido: a confirmação chega depois pelo webhook, sem prazo de reserva.
    const updated = await transact(db, `orders/${orderId}`, (current) => current.status === "pending"
      ? { ...current, expiresAt: null, updatedAt: Date.now(), payment: { ...paymentOf(current), status: "processing" } }
      : undefined);
    if (updated.committed) await db.ref(`pendingOrders/${orderId}`).remove();
  }
}

export async function startPayment(
  db: Database,
  orderId: string,
  returnUrl: string,
  stripe?: Stripe,
): Promise<{ mode: "stripe" | "mock"; url: string | null }> {
  const mode = stripe ? "stripe" : paymentMode();
  if (mode === "disabled") throw new OrderError("O pagamento ainda não está configurado no servidor.", 503);
  const order = await readOrder(db, orderId);
  if (order.status !== "pending") throw new OrderError("Este pedido não está mais aguardando pagamento.", 409);
  if (mode === "mock") return { mode, url: null };

  const api = stripe ?? stripeClient();
  const previous = paymentOf(order).sessionId;
  if (previous) {
    const session = await api.checkout.sessions.retrieve(String(previous));
    if (session.status === "open" && session.url) return { mode, url: session.url };
    await applySession(db, session, api);
    throw new OrderError("A situação deste pagamento mudou. Atualize o pedido.", 409);
  }

  const session = await createCheckoutSession(order, orderId, returnUrl, api);
  const expiresAt = Number(session.expires_at) * 1000 + 60_000;
  const saved = await transact(db, `orders/${orderId}`, (current) =>
    current.status === "pending" && !paymentOf(current).sessionId
      ? { ...current, expiresAt, updatedAt: Date.now(), payment: { ...paymentOf(current), provider: "stripe", sessionId: session.id } }
      : undefined);
  if (!saved.committed) {
    // Outro clique criou a sessão antes, ou o pedido foi cancelado: esta não pode ser paga.
    await api.checkout.sessions.expire(session.id);
    const current = saved.value;
    const winner = current?.status === "pending" ? paymentOf(current).sessionId : null;
    if (winner) return { mode, url: (await api.checkout.sessions.retrieve(String(winner))).url };
    throw new OrderError("Este pedido não está mais aguardando pagamento.", 409);
  }
  await db.ref(`pendingOrders/${orderId}`).update({ expiresAt });
  return { mode, url: session.url };
}

/** Consulta a Stripe quando o webhook ainda não chegou. */
export async function syncPayment(db: Database, orderId: string, stripe?: Stripe): Promise<void> {
  const order = await readOrder(db, orderId);
  const sessionId = paymentOf(order).sessionId;
  if (order.status !== "pending" || !sessionId) return;
  const api = stripe ?? stripeClient();
  await applySession(db, await api.checkout.sessions.retrieve(String(sessionId)), api);
}

/** Cancela um pedido não pago, garantindo antes que a sessão não possa mais ser paga. */
export async function cancelUnpaid(db: Database, orderId: string, reason: string, stripe?: Stripe): Promise<void> {
  const order = await readOrder(db, orderId);
  const sessionId = paymentOf(order).sessionId;
  if (order.status === "pending" && sessionId) {
    const api = stripe ?? stripeClient();
    let session = await api.checkout.sessions.retrieve(String(sessionId));
    if (session.status === "open") {
      try {
        session = await api.checkout.sessions.expire(session.id);
      } catch {
        session = await api.checkout.sessions.retrieve(session.id);
      }
    }
    if (session.payment_status === "paid") {
      await applySession(db, session, api);
      throw new OrderError("O pagamento já foi aprovado, então o pedido não pode mais ser cancelado aqui.", 409);
    }
  }
  if (!await cancelOrder(db, orderId, { from: ["pending"], reason })) {
    throw new OrderError("Só é possível cancelar um pedido que ainda não foi pago.", 409);
  }
}

/** Cancelamento pelo admin de um pedido já pago, com estorno. */
export async function refundOrder(db: Database, orderId: string, reason: string, stripe?: Stripe): Promise<void> {
  const order = await readOrder(db, orderId);
  if (!["paid", "shipped"].includes(String(order.status))) {
    throw new OrderError("Este pedido não pode ser estornado.", 409);
  }
  const payment = paymentOf(order);
  if (payment.provider === "stripe") {
    if (!payment.reference) throw new OrderError("O pagamento não tem referência para estorno.", 409);
    await (stripe ?? stripeClient()).refunds.create(
      { payment_intent: String(payment.reference) },
      { idempotencyKey: `refund-${orderId}` },
    );
  }
  if (!await cancelOrder(db, orderId, { from: ["paid", "shipped"], reason, refunded: true })) {
    throw new OrderError("A situação do pedido mudou. Atualize a página.", 409);
  }
}

/** Devolve ao catálogo as reservas vencidas. Chamado nas consultas e pela rotina diária. */
export async function releaseExpiredOrders(db: Database, stripe?: Stripe): Promise<void> {
  try {
    const pending = (await db.ref("pendingOrders").get()).val() as Record<string, { expiresAt?: number }> | null;
    const expired = Object.entries(pending ?? {}).filter(([, entry]) => Number(entry.expiresAt) < Date.now());
    await Promise.all(expired.slice(0, 20).map(async ([orderId]) => {
      try {
        // Um boleto já emitido, ou um pagamento cujo aviso se perdeu, não deve ser cancelado.
        await syncPayment(db, orderId, stripe);
        if (!(await db.ref(`pendingOrders/${orderId}`).get()).exists()) return;
        await cancelUnpaid(db, orderId, "O prazo para pagamento terminou.", stripe);
      } catch (error) {
        if (error instanceof OrderError) await db.ref(`pendingOrders/${orderId}`).remove();
        else console.error(`Reserva ${orderId} não liberada:`, error);
      }
    }));
  } catch (error) {
    console.error("Não foi possível verificar reservas vencidas:", error);
  }
}
