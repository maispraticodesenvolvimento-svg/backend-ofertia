import type { Database } from "firebase-admin/database";
import { OrderError, SOLD_STATUSES, type Row } from "./order-service";
import { paymentMode } from "./payments";

const DAY_MS = 24 * 60 * 60 * 1000;
const money = (value: number) => Number(value.toFixed(2));
const sum = (rows: Row[], key: string) => rows.reduce((total, row) => total + Number(row[key] ?? 0), 0);

export function summarizeFinance(input: {
  orders: Row[];
  offers: Row[];
  withdrawals: Row[];
  payoutDays: number;
  includeMock: boolean;
  now?: number;
}) {
  const now = input.now ?? Date.now();
  // Com a Stripe real ligada, vendas simuladas deixam de contar como dinheiro.
  const sales = input.orders.filter((order) => SOLD_STATUSES.includes(String(order.status)) &&
    (input.includeMock || (order.payment as Row | undefined)?.provider !== "mock"));
  // Com reclamação aberta, o valor da venda fica bloqueado mesmo depois do prazo.
  const disputed = sales.filter((order) => (order.dispute as Row | undefined)?.status === "open");
  const released = sales.filter((order) => !disputed.includes(order) &&
    Number(order.paidAt ?? 0) + input.payoutDays * DAY_MS <= now);
  const blocked = sum(disputed, "sellerNet");
  const totalWithdrawn = sum(input.withdrawals.filter((w) => w.status !== "rejected"), "amount");
  const gross = sales.reduce((total, order) => {
    const item = (Array.isArray(order.items) ? order.items[0] : {}) as Row;
    return total + Number(item.unitPrice ?? 0) * Number(item.quantity ?? 1);
  }, 0);
  const active = input.offers.filter((offer) => offer.status == null || offer.status === "active");
  return {
    availableBalance: money(Math.max(0, sum(released, "sellerNet") - totalWithdrawn)),
    releasedTotal: money(sum(released, "sellerNet")),
    blockedBalance: money(blocked),
    pendingBalance: money(sum(sales, "sellerNet") - sum(released, "sellerNet") - blocked),
    totalSold: money(gross),
    totalFees: money(sum(sales, "platformFee")),
    totalActiveSell: money(sum(active.filter((offer) => offer.type === "sell"), "price")),
    totalWithdrawn: money(totalWithdrawn),
    salesCount: sales.length,
    activeOffersCount: active.length,
  };
}

async function loadInputs(db: Database, uid: string) {
  const [orders, offers, payoutDays] = await Promise.all([
    db.ref("orders").get(),
    db.ref(`userOffers/${uid}`).get(),
    db.ref("settings/payments/payoutDays").get(),
  ]);
  return {
    orders: (Object.values(orders.val() ?? {}) as Row[]).filter((order) => order.sellerUid === uid),
    offers: Object.values(offers.val() ?? {}) as Row[],
    payoutDays: Math.max(0, Number(payoutDays.val()) || 0),
    includeMock: paymentMode() !== "stripe",
  };
}

const withIds = (value: unknown) =>
  Object.entries((value ?? {}) as Record<string, Row>).map(([id, row]): Row => ({ id, ...row }));

export async function userFinance(db: Database, uid: string) {
  const [inputs, saved] = await Promise.all([loadInputs(db, uid), db.ref(`userWithdrawals/${uid}`).get()]);
  const withdrawals = withIds(saved.val()).sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
  return { finance: { ...summarizeFinance({ ...inputs, withdrawals }), payoutDays: inputs.payoutDays }, withdrawals };
}

/**
 * Saques já pedidos que uma reclamação aberta depois deixou sem saldo liberado.
 * Devolve chaves "uid/id".
 */
export async function blockedWithdrawals(db: Database, users: Record<string, Record<string, Row>>): Promise<Set<string>> {
  const blocked = new Set<string>();
  await Promise.all(Object.entries(users).map(async ([uid, rows]) => {
    const waiting = Object.entries(rows).filter(([, row]) => row.status === "pending");
    if (!waiting.length) return;
    const { blockedBalance, releasedTotal } = summarizeFinance({ ...await loadInputs(db, uid), withdrawals: [] });
    if (blockedBalance <= 0) return;
    const paid = sum(Object.values(rows).filter((row) => row.status === "approved"), "amount");
    for (const [id, row] of waiting) {
      if (money(paid + Number(row.amount)) > releasedTotal) blocked.add(`${uid}/${id}`);
    }
  }));
  return blocked;
}

/** O saldo é conferido dentro da transação: dois pedidos simultâneos não o ultrapassam. */
export async function requestWithdrawal(
  db: Database,
  user: { uid: string; email?: string | null },
  input: { amount: number; pixKey: string; pixType: string },
) {
  const inputs = await loadInputs(db, user.uid);
  const id = db.ref(`userWithdrawals/${user.uid}`).push().key as string;
  const withdrawal = {
    userId: user.uid,
    userEmail: user.email ?? null,
    ...input,
    amount: money(input.amount),
    status: "pending",
    createdAt: Date.now(),
  };
  const result = await db.ref(`userWithdrawals/${user.uid}`).transaction((current: Record<string, Row> | null) => {
    const { availableBalance } = summarizeFinance({ ...inputs, withdrawals: Object.values(current ?? {}) });
    if (withdrawal.amount > availableBalance) return undefined;
    return { ...(current ?? {}), [id]: withdrawal };
  });
  if (!result.committed) throw new OrderError("O valor é maior que o saldo disponível.", 409);
  return { id, ...withdrawal };
}
