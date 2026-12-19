import { effectiveRole } from "./admin-role";
import type { Database } from "firebase-admin/database";

export type NotificationInput = { title: string; body: string; link?: string; productId?: string };

/** Uma falha ao notificar nunca deve desfazer a operação que já foi concluída. */
export async function notify(db: Database, uid: string, input: NotificationInput): Promise<void> {
  if (!uid) return;
  try {
    await db.ref(`users/${uid}/notifications`).push().set({
      title: input.title,
      body: input.body,
      link: input.link ?? null,
      productId: input.productId ?? null,
      read: false,
      createdAt: Date.now(),
    });
  } catch (error) {
    console.error("A notificação não foi gravada:", error);
  }
}

/** Avisos administrativos ficam ligados até serem desligados nas configurações. */
export async function notifyAdmins(
  db: Database,
  setting: "newOrders" | "newNegotiations" | "dailySummary" | "disputes",
  input: NotificationInput,
): Promise<void> {
  try {
    if ((await db.ref(`settings/notifications/${setting}`).get()).val() === false) return;
    const users = (await db.ref("users").get()).val() as Record<string, { role?: string; email?: string }> | null;
    const admins = Object.entries(users ?? {})
      .filter(([, user]) => effectiveRole(user?.role, user?.email) === "admin")
      .map(([uid]) => uid);
    await Promise.all(admins.map((uid) => notify(db, uid, input)));
  } catch (error) {
    console.error("Os administradores não foram notificados:", error);
  }
}

/** Avisa quem tem uma oferta ativa do tipo oposto no mesmo produto. */
export async function notifyCounterparts(
  db: Database,
  offer: { productId: string; productName: string; type: "buy" | "sell"; userId: string; price: number },
): Promise<void> {
  try {
    const offers = (await db.ref(`productOffers/${offer.productId}`).get()).val() as
      Record<string, { type?: string; status?: string; userId?: string; exclusiveTo?: string }> | null;
    const recipients = new Set(Object.values(offers ?? {})
      .filter((other) => other.type !== offer.type && (other.status == null || other.status === "active") &&
        !other.exclusiveTo && other.userId && other.userId !== offer.userId)
      .map((other) => other.userId as string));
    const price = `R$ ${offer.price.toFixed(2).replace(".", ",")}`;
    await Promise.all([...recipients].map((uid) => notify(db, uid, {
      title: offer.type === "buy" ? "Nova oferta de compra" : "Nova oferta de venda",
      body: offer.type === "buy"
        ? `Um comprador oferece ${price} por ${offer.productName}.`
        : `${offer.productName} está à venda por ${price}.`,
      link: `/buyer/product/${offer.productId}`,
      productId: offer.productId,
    })));
  } catch (error) {
    console.error("Os interessados não foram notificados:", error);
  }
}

/** Notificações antigas não guardavam o produto; nelas ele é descoberto pelo link. */
async function notificationProduct(db: Database, item: Record<string, unknown>): Promise<string | null> {
  if (typeof item.productId === "string" && item.productId) return item.productId;
  const [, kind, id] = /^\/buyer\/(product|order)\/([\w-]+)/.exec(String(item.link ?? "")) ?? [];
  if (!id) return null;
  if (kind === "product") return id;
  const productId = (await db.ref(`orders/${id}/items/0/productId`).get()).val();
  return typeof productId === "string" ? productId : null;
}

/** Produto de cada notificação e a primeira foto de cada produto, sem repetir imagens. */
export async function notificationImages(
  db: Database,
  items: Record<string, Record<string, unknown>>,
): Promise<{ products: Record<string, string>; images: Record<string, string> }> {
  const products: Record<string, string> = {};
  await Promise.all(Object.entries(items).map(async ([id, item]) => {
    const productId = await notificationProduct(db, item);
    if (productId) products[id] = productId;
  }));
  const images: Record<string, string> = {};
  await Promise.all([...new Set(Object.values(products))].map(async (productId) => {
    const product = (await db.ref(`products/${productId}`).get()).val() as { imageIds?: unknown; imageId?: unknown } | null;
    const imageId = (Array.isArray(product?.imageIds) ? product.imageIds[0] : null) ?? product?.imageId;
    if (typeof imageId !== "string" || !imageId) return;
    const image = (await db.ref(`media/products/${imageId}/dataUrl`).get()).val();
    if (typeof image === "string") images[productId] = image;
  }));
  return { products, images };
}
