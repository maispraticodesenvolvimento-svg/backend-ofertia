import type { Database } from "firebase-admin/database";
import { notify } from "./notifications";
import { firstItem, OrderError, type OrderRole, type Row } from "./order-service";

/** Papel em que a pessoa foi avaliada: quem vende e compra tem duas notas. */
export type RatedRole = "buyer" | "seller";
export type Reputation = { average: number | null; count: number; sales?: number };

const ratedBy = { buyer: "seller", seller: "buyer" } as const;

/** A nota é sempre calculada das avaliações gravadas, sem um total que possa ficar errado. */
async function ratingsOf(db: Database, uid: string, role: RatedRole): Promise<Row[]> {
  if (!uid) return [];
  return Object.values((await db.ref(`userRatings/${uid}/${role}`).get()).val() ?? {}) as Row[];
}

function summarize(ratings: Row[]): Reputation {
  const sum = ratings.reduce((total, rating) => total + Number(rating.stars ?? 0), 0);
  return { average: ratings.length ? Number((sum / ratings.length).toFixed(1)) : null, count: ratings.length };
}

/** Cada oferta de venda é uma unidade: as marcadas como vendidas são as vendas pagas e não estornadas. */
async function salesOf(db: Database, uid: string): Promise<number> {
  if (!uid) return 0;
  const offers = Object.values((await db.ref(`userOffers/${uid}`).get()).val() ?? {}) as Row[];
  return offers.filter((offer) => offer.type === "sell" && offer.status === "sold").length;
}

export async function reputationOf(db: Database, uid: string, role: RatedRole): Promise<Reputation> {
  if (role === "buyer") return summarize(await ratingsOf(db, uid, role));
  const [ratings, sales] = await Promise.all([ratingsOf(db, uid, role), salesOf(db, uid)]);
  return { ...summarize(ratings), sales };
}

/** Nota e comentários recentes, sem identificar quem avaliou. */
export async function publicReputation(db: Database, uid: string) {
  const details = async (role: RatedRole) => {
    const ratings = await ratingsOf(db, uid, role);
    return {
      ...summarize(ratings),
      recent: ratings
        .sort((a, b) => Number(b.createdAt) - Number(a.createdAt))
        .slice(0, 10)
        .map(({ stars, comment, createdAt }) => ({ stars, comment: comment ?? "", createdAt })),
    };
  };
  const [seller, buyer, sales] = await Promise.all([details("seller"), details("buyer"), salesOf(db, uid)]);
  return { seller: { ...seller, sales }, buyer };
}

/** Acrescenta a nota de quem publicou cada oferta: vendedor nas vendas, comprador nas compras. */
export async function withReputation<T extends Row>(db: Database, offers: T[]): Promise<(T & { userReputation: Reputation })[]> {
  const cache = new Map<string, Promise<Reputation>>();
  return Promise.all(offers.map(async (offer) => {
    const role: RatedRole = offer.type === "buy" ? "buyer" : "seller";
    const key = `${offer.userId}/${role}`;
    if (!cache.has(key)) cache.set(key, reputationOf(db, String(offer.userId ?? ""), role));
    return { ...offer, userReputation: await cache.get(key)! };
  }));
}

/** O que a página do pedido mostra: a nota da outra pessoa e a avaliação que eu já fiz. */
export async function orderReputation(db: Database, orderId: string, order: Row, role: OrderRole) {
  if (role === "admin" || !order.sellerUid) return {};
  const other = ratedBy[role];
  const uid = String(other === "seller" ? order.sellerUid : order.customerUid);
  const [reputation, mine] = await Promise.all([
    reputationOf(db, uid, other),
    db.ref(`userRatings/${uid}/${other}/${orderId}`).get(),
  ]);
  const rating = mine.val() as Row | null;
  return {
    counterpart: { uid, role: other, reputation },
    myRating: rating ? { stars: rating.stars, comment: rating.comment ?? "" } : null,
  };
}

export async function rateOrder(
  db: Database,
  orderId: string,
  order: Row,
  author: { uid: string; role: OrderRole },
  starsValue: unknown,
  commentValue: unknown,
): Promise<void> {
  if (author.role === "admin") throw new OrderError("Só comprador e vendedor podem se avaliar.", 403);
  if (typeof starsValue !== "number" || !Number.isInteger(starsValue) || starsValue < 0 || starsValue > 5) {
    throw new OrderError("Escolha uma nota de 0 a 5 estrelas.", 400);
  }
  const comment = typeof commentValue === "string" ? commentValue.trim() : "";
  if (comment.length > 500) throw new OrderError("O comentário pode ter no máximo 500 caracteres.", 400);
  if (order.status !== "delivered") throw new OrderError("A avaliação é liberada depois que o pedido for recebido.", 409);
  if (!order.sellerUid) throw new OrderError("Este pedido não tem um vendedor para avaliar.", 409);

  const role = ratedBy[author.role];
  const uid = String(role === "seller" ? order.sellerUid : order.customerUid);
  // Só grava se ainda não existir, mesmo com dois envios ao mesmo tempo.
  const result = await db.ref(`userRatings/${uid}/${role}/${orderId}`).transaction((current: Row | null) =>
    current === null ? { stars: starsValue, comment, from: author.uid, createdAt: Date.now() } : undefined);
  if (!result.committed) throw new OrderError("Você já avaliou este pedido.", 409);

  const item = firstItem(order);
  await notify(db, uid, {
    title: "Você recebeu uma avaliação",
    body: `${role === "seller" ? "O comprador" : "O vendedor"} deu ${starsValue} de 5 estrelas na negociação de ${item.name}.`,
    link: `/buyer/order/${orderId}`,
    productId: String(item.productId),
  });
}
