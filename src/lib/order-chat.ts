import type { Database } from "firebase-admin/database";
import { notify, notifyAdmins } from "./notifications";
import { firstItem, OrderError, SOLD_STATUSES, transact, type OrderRole, type Row } from "./order-service";

export const DISPUTE_REASONS = ["Não recebi o produto", "Produto com defeito", "Produto diferente do anunciado", "Outro problema"];

/** Quem está com a conversa aberta consulta a cada poucos segundos e não precisa ser notificado. */
const ONLINE_MS = 30 * 1000;
const MAX_MESSAGES = 200;

type Author = { uid: string; role: OrderRole };

const authorName: Record<OrderRole, string> = { buyer: "O comprador", seller: "O vendedor", admin: "A equipe Ofertia" };

function cleanText(value: unknown, max: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length > max) throw new OrderError(`Use no máximo ${max} caracteres.`, 400);
  return text;
}

function participantUid(order: Row, role: "buyer" | "seller"): string {
  return String((role === "buyer" ? order.customerUid : order.sellerUid) ?? "");
}

const chatLink = (orderId: string) => `/buyer/order/${orderId}?chat=1`;

async function addMessage(db: Database, orderId: string, author: Author, text: string, kind: "text" | "dispute" | "resolved") {
  const message = { from: author.role, uid: author.uid, text, kind, createdAt: Date.now() };
  const ref = db.ref(`orderChats/${orderId}/messages`).push();
  await ref.set(message);
  const { uid: _uid, ...visible } = message;
  return { id: ref.key, ...visible };
}

/** Uma única notificação por pessoa até ela abrir a conversa. */
async function notifyUnread(db: Database, orderId: string, order: Row, author: Author, text: string) {
  await Promise.all((["buyer", "seller"] as const).filter((role) => role !== author.role).map(async (role) => {
    const uid = participantUid(order, role);
    if (!uid) return;
    const seen = Number((await db.ref(`orderChats/${orderId}/seen/${role}`).get()).val() ?? 0);
    if (Date.now() - seen < ONLINE_MS) return;
    const claim = await db.ref(`orderChats/${orderId}/notified/${role}`)
      .transaction((current: boolean | null) => current === true ? undefined : true);
    if (!claim.committed) return;
    const item = firstItem(order);
    await notify(db, uid, {
      title: "Nova mensagem",
      body: `${authorName[author.role]} escreveu sobre ${item.name}: ${text.length > 80 ? `${text.slice(0, 80)}...` : text}`,
      link: chatLink(orderId),
      productId: String(item.productId),
    });
  }));
}

/** Mensagens do pedido. Abrir a conversa marca como lida para quem consultou. */
export async function readChat(db: Database, orderId: string, role: OrderRole): Promise<Row[]> {
  const ref = db.ref(`orderChats/${orderId}`);
  const chat = (await ref.get()).val() as { messages?: Record<string, Row> } | null;
  if (role !== "admin") await ref.update({ [`seen/${role}`]: Date.now(), [`notified/${role}`]: null });
  return Object.entries(chat?.messages ?? {})
    .map(([id, { uid: _uid, ...message }]): Row => ({ id, ...message }))
    .sort((a, b) => Number(a.createdAt) - Number(b.createdAt))
    .slice(-MAX_MESSAGES);
}

export async function sendMessage(db: Database, orderId: string, order: Row, author: Author, value: unknown) {
  const text = cleanText(value, 1000);
  if (!text) throw new OrderError("Escreva uma mensagem.", 400);
  if (!order.sellerUid) throw new OrderError("Este pedido não tem um vendedor para conversar.", 409);
  if (order.status === "cancelled") throw new OrderError("Este pedido foi cancelado e a conversa está encerrada.", 409);
  const message = await addMessage(db, orderId, author, text, "text");
  await notifyUnread(db, orderId, order, author, text);
  return message;
}

/** O comprador abre a reclamação; ela aparece na mesma conversa e avisa vendedor e administradores. */
export async function openDispute(db: Database, orderId: string, author: Author, reasonValue: unknown, descriptionValue: unknown) {
  if (author.role !== "buyer") throw new OrderError("Só o comprador pode abrir uma reclamação.", 403);
  const reason = DISPUTE_REASONS.find((item) => item === reasonValue);
  if (!reason) throw new OrderError("Escolha o motivo da reclamação.", 400);
  const description = cleanText(descriptionValue, 1000);
  if (description.length < 10) throw new OrderError("Conte o que aconteceu em pelo menos 10 caracteres.", 400);

  const result = await transact(db, `orders/${orderId}`, (order) =>
    SOLD_STATUSES.includes(String(order.status)) && order.sellerUid && (order.dispute as Row | undefined)?.status !== "open"
      ? { ...order, dispute: { status: "open", reason, description, openedAt: Date.now() }, updatedAt: Date.now() }
      : undefined);
  const order = result.value;
  if (!order) throw new OrderError("Pedido não encontrado.", 404);
  if (!result.committed) {
    throw new OrderError((order.dispute as Row | undefined)?.status === "open"
      ? "Já existe uma reclamação aberta neste pedido."
      : "Só é possível reclamar de um pedido pago.", 409);
  }

  await addMessage(db, orderId, author, `${reason}: ${description}`, "dispute");
  const item = firstItem(order);
  const productId = String(item.productId);
  await Promise.all([
    notify(db, String(order.sellerUid), {
      title: "Reclamação aberta",
      body: `O comprador de ${item.name} informou: ${reason}. O valor da venda fica bloqueado até a reclamação ser encerrada. Responda na conversa do pedido.`,
      link: chatLink(orderId),
      productId,
    }),
    notifyAdmins(db, "disputes", {
      title: "Nova reclamação",
      body: `${item.name}: ${reason}.`,
      link: `/admin/orders/${orderId}`,
      productId,
    }),
  ]);
}

/** O vendedor não encerra a reclamação: isso cabe a quem reclamou ou à plataforma. */
export async function resolveDispute(db: Database, orderId: string, author: Author) {
  if (author.role === "seller") throw new OrderError("Só o comprador ou a plataforma podem encerrar a reclamação.", 403);
  const result = await transact(db, `orders/${orderId}`, (order) => {
    const dispute = order.dispute as Row | undefined;
    return dispute?.status === "open"
      ? { ...order, dispute: { ...dispute, status: "resolved", resolvedAt: Date.now(), resolvedBy: author.role }, updatedAt: Date.now() }
      : undefined;
  });
  const order = result.value;
  if (!order) throw new OrderError("Pedido não encontrado.", 404);
  if (!result.committed) throw new OrderError("Não há reclamação aberta neste pedido.", 409);

  await addMessage(db, orderId, author, `${authorName[author.role]} encerrou a reclamação.`, "resolved");
  const item = firstItem(order);
  const recipients = author.role === "admin" ? ["buyer", "seller"] as const : ["seller"] as const;
  await Promise.all(recipients.map((role) => notify(db, participantUid(order, role), {
    title: "Reclamação encerrada",
    body: `${authorName[author.role]} encerrou a reclamação sobre ${item.name}.${role === "seller" ? " O valor da venda foi desbloqueado." : ""}`,
    link: chatLink(orderId),
    productId: String(item.productId),
  })));
}
