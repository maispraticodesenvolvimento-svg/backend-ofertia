import type { Database } from "firebase-admin/database";
import { notify, notifyAdmins } from "./notifications";

export type Row = Record<string, unknown>;

export class OrderError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "OrderError";
  }
}

/** Tempo que a oferta fica reservada aguardando o início do pagamento. */
export const RESERVATION_MS = 40 * 60 * 1000;

export const SOLD_STATUSES = ["paid", "shipped", "delivered"];

const record = (value: unknown): Row =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};

export function firstItem(order: Row): Row {
  return record(Array.isArray(order.items) ? order.items[0] : null);
}

/**
 * Transação que só altera registros existentes.
 * O SDK chama a função primeiro com null (cache vazio). Abortar nesse momento
 * encerraria a transação sem consultar o servidor, por isso null é devolvido.
 */
export async function transact(
  db: Database,
  path: string,
  update: (current: Row) => Row | undefined,
): Promise<{ committed: boolean; value: Row | null }> {
  let applied = false;
  const result = await db.ref(path).transaction((current: Row | null) => {
    applied = false;
    if (current === null) return null;
    const next = update(current);
    if (next === undefined) return undefined;
    applied = true;
    return next;
  });
  return { committed: result.committed && applied, value: result.snapshot.val() as Row | null };
}

async function releaseOffer(db: Database, productId: string, offerId: string, orderId: string) {
  const released = await transact(db, `productOffers/${productId}/${offerId}`, (offer) =>
    offer.orderId === orderId ? { ...offer, status: "active", orderId: null, updatedAt: Date.now() } : undefined);
  if (released.committed && released.value?.userId) {
    await db.ref(`userOffers/${released.value.userId}/${offerId}`).update({ status: "active" });
  }
}

async function restoreStock(db: Database, productId: string, quantity: number) {
  await transact(db, `products/${productId}`, (product) =>
    ({ ...product, stock: Number(product.stock ?? 0) + quantity, updatedAt: Date.now() }));
}

export async function createOrder(db: Database, input: {
  buyer: { uid: string; email?: string | null };
  productId: string;
  offerId: string;
  expectedPrice: number;
  shipping: Row;
  paymentMethod: string;
  deliveryAddress: Row;
}): Promise<Row & { id: string }> {
  const { buyer, productId, offerId } = input;
  const now = Date.now();
  const orderRef = db.ref("orders").push();
  const orderId = orderRef.key as string;

  // Cada oferta de venda corresponde a uma unidade: quem reserva primeiro compra.
  const held = await transact(db, `productOffers/${productId}/${offerId}`, (offer) => {
    const available = offer.type === "sell" && (offer.status == null || offer.status === "active") &&
      (offer.exclusiveTo == null || offer.exclusiveTo === buyer.uid) && offer.userId !== buyer.uid &&
      Number(offer.price) === input.expectedPrice;
    return available ? { ...offer, status: "reserved", orderId, updatedAt: now } : undefined;
  });
  if (!held.committed || !held.value) {
    throw new OrderError("A oferta mudou ou não está mais disponível. Volte ao produto e tente de novo.", 409);
  }
  const offer = held.value;

  let stockTaken = false;
  try {
    const stock = await transact(db, `products/${productId}`, (product) =>
      product.status === "active" && Number(product.stock) >= 1
        ? { ...product, stock: Number(product.stock) - 1, updatedAt: now }
        : undefined);
    if (!stock.committed) {
      throw stock.value?.status === "active"
        ? new OrderError("Este produto está sem estoque no catálogo.", 409)
        : new OrderError("Produto indisponível.", 404);
    }
    stockTaken = true;

    const unitPrice = Number(offer.price);
    const shippingPrice = Number(input.shipping.shippingPrice ?? 0);
    const order: Row = {
      customerUid: buyer.uid,
      customerEmail: buyer.email ?? null,
      items: [{ productId, name: offer.productName ?? stock.value?.name ?? "Produto", unitPrice, quantity: 1 }],
      offerId,
      buyOfferId: offer.buyOfferId ?? null,
      sellerUid: offer.userId ?? null,
      sellerName: offer.userName ?? null,
      shipping: input.shipping,
      deliveryAddress: input.deliveryAddress,
      total: Number((unitPrice + shippingPrice).toFixed(2)),
      status: "pending",
      payment: { method: input.paymentMethod, status: "pending" },
      expiresAt: now + RESERVATION_MS,
      createdAt: now,
      updatedAt: now,
    };
    await db.ref().update({
      [`orders/${orderId}`]: order,
      [`pendingOrders/${orderId}`]: { expiresAt: now + RESERVATION_MS },
      [`userOffers/${offer.userId}/${offerId}/status`]: "reserved",
    });
    await notify(db, buyer.uid, {
      title: "Pedido criado",
      body: `Falta pagar o pedido de ${firstItem(order).name}. A reserva é temporária.`,
      link: `/buyer/order/${orderId}`,
      productId,
    });
    return { id: orderId, ...order };
  } catch (error) {
    await releaseOffer(db, productId, offerId, orderId);
    if (stockTaken) await restoreStock(db, productId, 1);
    throw error;
  }
}

export type PaidResult = "paid" | "already" | "cancelled";

/** Confirma o pagamento uma única vez, mesmo com avisos repetidos do provedor. */
export async function markPaid(
  db: Database,
  orderId: string,
  payment: { provider: "stripe" | "mock"; reference: string | null },
): Promise<PaidResult> {
  const settings = record((await db.ref("settings/payments").get()).val());
  const feePercent = Math.min(100, Math.max(0, Number(settings.feePercent) || 0));
  const now = Date.now();

  const result = await transact(db, `orders/${orderId}`, (order) => {
    if (order.status !== "pending") return undefined;
    const item = firstItem(order);
    const gross = Number(item.unitPrice) * Number(item.quantity ?? 1);
    const shipping = record(order.shipping);
    const platformFee = Number((gross * feePercent / 100).toFixed(2));
    // Frete grátis é oferecido pelo vendedor; nos demais casos o comprador já pagou.
    const sellerShipping = shipping.freeShipping === true ? Number(shipping.carrierPrice ?? 0) : 0;
    return {
      ...order,
      status: "paid",
      paidAt: now,
      updatedAt: now,
      expiresAt: null,
      feePercent,
      platformFee,
      sellerNet: Number(Math.max(0, gross - platformFee - sellerShipping).toFixed(2)),
      payment: { ...record(order.payment), status: "paid", ...payment },
    };
  });

  const order = result.value;
  if (!order) throw new OrderError("Pedido não encontrado.", 404);
  if (order.status === "cancelled") return "cancelled";

  const item = firstItem(order);
  // Repetir estas gravações é inofensivo e conserta uma confirmação interrompida.
  if (order.status === "paid") {
    const updates: Row = { [`pendingOrders/${orderId}`]: null };
    if (order.offerId && order.sellerUid) {
      updates[`productOffers/${item.productId}/${order.offerId}/status`] = "sold";
      updates[`userOffers/${order.sellerUid}/${order.offerId}/status`] = "sold";
    }
    if (order.buyOfferId) {
      updates[`negotiations/${order.buyOfferId}/status`] = "completed";
      updates[`userOffers/${order.customerUid}/${order.buyOfferId}/status`] = "completed";
    }
    await db.ref().update(updates);
  }
  if (!result.committed) return "already";

  const link = `/buyer/order/${orderId}`;
  await Promise.all([
    notify(db, String(order.customerUid), {
      title: "Pagamento aprovado",
      body: `O pagamento de ${item.name} foi confirmado. O vendedor já foi avisado.`,
      link,
      productId: String(item.productId),
    }),
    order.sellerUid ? notify(db, String(order.sellerUid), {
      title: "Você vendeu!",
      body: `${item.name} foi pago. Confira o endereço e envie o produto.`,
      link,
      productId: String(item.productId),
    }) : null,
    notifyAdmins(db, "newOrders", {
      title: "Novo pedido pago",
      body: `${item.name}, total de R$ ${Number(order.total).toFixed(2).replace(".", ",")}.`,
      link: "/admin/orders",
      productId: String(item.productId),
    }),
  ]);
  return "paid";
}

/** Cancela, devolve o estoque e libera a oferta. Só age se o pedido estiver em `from`. */
export async function cancelOrder(
  db: Database,
  orderId: string,
  options: { from: string[]; reason: string; refunded?: boolean },
): Promise<boolean> {
  const result = await transact(db, `orders/${orderId}`, (order) =>
    options.from.includes(String(order.status))
      ? {
          ...order,
          status: "cancelled",
          cancelReason: options.reason,
          cancelledAt: Date.now(),
          updatedAt: Date.now(),
          expiresAt: null,
          payment: { ...record(order.payment), status: options.refunded ? "refunded" : "cancelled" },
        }
      : undefined);
  if (!result.committed || !result.value) return false;

  const order = result.value;
  const item = firstItem(order);
  const productId = String(item.productId);
  await db.ref(`pendingOrders/${orderId}`).remove();
  if (order.offerId) await releaseOffer(db, productId, String(order.offerId), orderId);
  await restoreStock(db, productId, Number(item.quantity ?? 1));

  const link = `/buyer/order/${orderId}`;
  await notify(db, String(order.customerUid), {
    title: "Pedido cancelado",
    body: `${item.name}: ${options.reason}${options.refunded ? " O valor será estornado." : ""}`,
    link,
    productId,
  });
  if (options.refunded && order.sellerUid) {
    await notify(db, String(order.sellerUid), {
      title: "Venda cancelada",
      body: `${item.name}: ${options.reason} Não envie o produto.`,
      link,
      productId,
    });
  }
  return true;
}

export type OrderRole = "buyer" | "seller" | "admin";

export async function advanceOrder(
  db: Database,
  orderId: string,
  role: OrderRole,
  action: "ship" | "deliver",
  trackingCode?: string,
): Promise<void> {
  const allowed = action === "ship" ? ["seller", "admin"] : ["buyer", "admin"];
  if (!allowed.includes(role)) throw new OrderError("Você não pode fazer esta alteração no pedido.", 403);

  const from = action === "ship" ? "paid" : "shipped";
  const now = Date.now();
  const result = await transact(db, `orders/${orderId}`, (order) => {
    if (order.status !== from) return undefined;
    return action === "ship"
      ? { ...order, status: "shipped", shippedAt: now, updatedAt: now, trackingCode: trackingCode || null }
      : { ...order, status: "delivered", deliveredAt: now, updatedAt: now };
  });
  if (!result.value) throw new OrderError("Pedido não encontrado.", 404);
  if (!result.committed) {
    throw new OrderError(action === "ship"
      ? "Só é possível enviar um pedido pago."
      : "Só é possível confirmar a entrega de um pedido enviado.", 409);
  }

  const order = result.value;
  const { name, productId: itemProductId } = firstItem(order);
  const productId = String(itemProductId);
  const link = `/buyer/order/${orderId}`;
  if (action === "ship") {
    await notify(db, String(order.customerUid), {
      title: "Pedido enviado",
      body: `${name} está a caminho.${trackingCode ? ` Rastreio: ${trackingCode}.` : ""}`,
      link,
      productId,
    });
  } else if (order.sellerUid) {
    await Promise.all([
      notify(db, String(order.sellerUid), {
        title: "Pedido entregue: avalie o comprador",
        body: `A entrega de ${name} foi confirmada. Dê de 0 a 5 estrelas ao comprador.`,
        link,
        productId,
      }),
      notify(db, String(order.customerUid), {
        title: "Pedido recebido: avalie o vendedor",
        body: `Como foi comprar ${name}? Dê de 0 a 5 estrelas ao vendedor.`,
        link,
        productId,
      }),
    ]);
  }
}

/** O vendedor só recebe os dados de entrega depois do pagamento, e nunca e-mail ou documento. */
export function orderView(id: string, order: Row, role: OrderRole): Row {
  if (role !== "seller") return { id, ...order };
  const { customerEmail: _email, payment, deliveryAddress, ...rest } = order;
  const { document: _document, ...address } = record(deliveryAddress);
  const { method, status, provider } = record(payment);
  return {
    id,
    ...rest,
    payment: { method: method ?? null, status: status ?? null, provider: provider ?? null },
    ...(SOLD_STATUSES.includes(String(order.status)) && deliveryAddress ? { deliveryAddress: address } : {}),
  };
}
