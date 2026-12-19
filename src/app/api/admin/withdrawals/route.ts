import { apiError, asRecord } from "@/lib/api-response";
import { blockedWithdrawals } from "@/lib/finance";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { notify } from "@/lib/notifications";
import { transact, type Row } from "@/lib/order-service";
import { requireAdmin } from "@/lib/require-user";
import { validFirebaseKey } from "@/lib/shipping-rules";

export async function GET(request: Request) {
  try {
    await requireAdmin(request);
    const users = ((await realtimeDatabase.ref("userWithdrawals").get()).val() ?? {}) as Record<string, Record<string, Row>>;
    const blocked = await blockedWithdrawals(realtimeDatabase, users);
    const items = Object.entries(users)
      .flatMap(([uid, rows]) => Object.entries(rows).map(([id, row]): Row => ({ ...row, id, userId: uid, blocked: blocked.has(`${uid}/${id}`) })))
      .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
    return Response.json({ items });
  } catch (error) {
    return apiError(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const admin = await requireAdmin(request);
    const body = asRecord(await request.json());
    const { userId, id, status } = body ?? {};
    if (!validFirebaseKey(userId) || !validFirebaseKey(id) || (status !== "approved" && status !== "rejected")) {
      return Response.json({ error: "Informe o saque e a decisão." }, { status: 400 });
    }
    if (status === "approved") {
      const rows = ((await realtimeDatabase.ref(`userWithdrawals/${userId}`).get()).val() ?? {}) as Record<string, Row>;
      if ((await blockedWithdrawals(realtimeDatabase, { [userId]: rows })).has(`${userId}/${id}`)) {
        return Response.json({ error: "Saque bloqueado: há uma reclamação aberta em uma venda deste vendedor." }, { status: 409 });
      }
    }
    const result = await transact(realtimeDatabase, `userWithdrawals/${userId}/${id}`, (row) =>
      row.status === "pending" ? { ...row, status, reviewedBy: admin.uid, reviewedAt: Date.now() } : undefined);
    if (!result.value) return Response.json({ error: "Saque não encontrado." }, { status: 404 });
    if (!result.committed) return Response.json({ error: "Este saque já foi analisado." }, { status: 409 });

    const amount = `R$ ${Number(result.value.amount).toFixed(2).replace(".", ",")}`;
    await notify(realtimeDatabase, userId, status === "approved"
      ? { title: "Saque pago", body: `O Pix de ${amount} foi enviado.`, link: "/buyer/hub?tab=3" }
      : { title: "Saque recusado", body: `O saque de ${amount} foi recusado e o valor voltou ao saldo.`, link: "/buyer/hub?tab=3" });
    return Response.json({ item: { ...result.value, id, userId } });
  } catch (error) {
    return apiError(error);
  }
}
