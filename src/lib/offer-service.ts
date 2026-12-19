import type { Database } from "firebase-admin/database";
import { notify, notifyAdmins } from "./notifications";
import { OrderError, transact, type Row } from "./order-service";

const isOpen = (offer: Row) => offer.status == null || offer.status === "active";

/** Ofertas exclusivas só aparecem para o comprador a quem foram feitas e para o próprio vendedor. */
export function visibleOffer(offer: Row, uid: string | null): boolean {
  return isOpen(offer) && (offer.exclusiveTo == null || offer.exclusiveTo === uid || offer.userId === uid);
}

/**
 * O vendedor aceita uma oferta de compra: ela sai da lista e vira uma oferta de
 * venda pelo mesmo valor, que só aquele comprador pode pagar.
 */
export async function acceptBuyOffer(
  db: Database,
  seller: { uid: string; name: string; email?: string | null },
  productId: string,
  buyOfferId: string,
): Promise<Row> {
  const now = Date.now();
  const accepted = await transact(db, `productOffers/${productId}/${buyOfferId}`, (offer) =>
    offer.type === "buy" && isOpen(offer) && offer.userId !== seller.uid
      ? { ...offer, status: "accepted", acceptedBy: seller.uid, updatedAt: now }
      : undefined);
  const buy = accepted.value;
  if (!buy) throw new OrderError("Oferta não encontrada.", 404);
  if (!accepted.committed) {
    throw new OrderError(buy.userId === seller.uid
      ? "Você não pode aceitar a própria oferta."
      : "Esta oferta de compra não está mais disponível.", 409);
  }

  const offerId = db.ref(`productOffers/${productId}`).push().key as string;
  const offer: Row = {
    productId,
    productName: buy.productName ?? "Produto",
    type: "sell",
    userId: seller.uid,
    userName: seller.name,
    userEmail: seller.email ?? null,
    price: Number(buy.price),
    freeShipping: buy.freeShipping === true,
    shippingPrice: 0,
    paymentMethods: buy.paymentMethods ?? ["Pix", "Cartão de Crédito"],
    condition: buy.condition ?? "Novo",
    notes: "",
    status: "active",
    exclusiveTo: buy.userId,
    buyOfferId,
    createdAt: now,
    updatedAt: now,
  };
  await db.ref().update({
    [`productOffers/${productId}/${offerId}`]: offer,
    [`userOffers/${seller.uid}/${offerId}`]: { ...offer, id: offerId },
    [`userOffers/${buy.userId}/${buyOfferId}/status`]: "accepted",
    [`negotiations/${buyOfferId}/status`]: "accepted",
    [`negotiations/${buyOfferId}/customerUid`]: buy.userId,
    [`negotiations/${buyOfferId}/customerEmail`]: buy.userEmail ?? null,
    [`negotiations/${buyOfferId}/productId`]: productId,
    [`negotiations/${buyOfferId}/productName`]: offer.productName,
    [`negotiations/${buyOfferId}/offerPrice`]: offer.price,
    [`negotiations/${buyOfferId}/createdAt`]: buy.createdAt ?? now,
    [`negotiations/${buyOfferId}/sellerUid`]: seller.uid,
    [`negotiations/${buyOfferId}/updatedAt`]: now,
  });
  await notify(db, String(buy.userId), {
    title: "Sua oferta foi aceita!",
    body: `${seller.name} aceitou vender ${offer.productName} pelo seu preço. Toque para concluir a compra.`,
    link: `/buyer/checkout/offer/${productId}/${buyOfferId}`,
    productId,
  });
  await notifyAdmins(db, "newNegotiations", {
    title: "Negociação aceita",
    body: `${offer.productName} por R$ ${Number(offer.price).toFixed(2).replace(".", ",")}.`,
    link: "/admin/negotiations",
    productId,
  });
  return { id: offerId, ...offer };
}

/** Remove uma oferta do próprio usuário. Nunca toca em ofertas de terceiros. */
export async function removeOffer(db: Database, uid: string, offerId: string): Promise<void> {
  const own = (await db.ref(`userOffers/${uid}/${offerId}`).get()).val() as Row | null;
  if (!own) throw new OrderError("Oferta não encontrada.", 404);
  // O produto vem do registro do servidor, não do que o cliente informou.
  const productId = String(own.productId ?? "");
  const path = `productOffers/${productId}/${offerId}`;
  const closed = await transact(db, path, (offer) =>
    offer.userId === uid && isOpen(offer) ? { ...offer, status: "removed" } : undefined);
  if (closed.value && !closed.committed) {
    throw new OrderError(closed.value.userId === uid
      ? "Esta oferta já está reservada, aceita ou vendida e não pode ser cancelada."
      : "Você só pode cancelar suas próprias ofertas.", closed.value.userId === uid ? 409 : 403);
  }

  const updates: Row = { [path]: null, [`userOffers/${uid}/${offerId}`]: null };
  if (own.type === "buy" && (await db.ref(`negotiations/${offerId}`).get()).exists()) {
    updates[`negotiations/${offerId}/status`] = "cancelled";
  }
  const exclusiveTo = closed.value?.exclusiveTo;
  if (exclusiveTo && own.buyOfferId) {
    updates[`negotiations/${own.buyOfferId}/status`] = "cancelled";
    updates[`userOffers/${exclusiveTo}/${own.buyOfferId}/status`] = "cancelled";
  }
  await db.ref().update(updates);
  if (exclusiveTo) {
    await notify(db, String(exclusiveTo), {
      title: "Venda cancelada pelo vendedor",
      body: `${own.productName} não está mais reservado para você.`,
      link: `/buyer/product/${productId}`,
      productId,
    });
  }
}
