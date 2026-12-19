import { requireUser } from "@/lib/require-user";
import { apiError, asRecord } from "@/lib/api-response";
import { requestWithdrawal, userFinance } from "@/lib/finance";
import { realtimeDatabase } from "@/lib/firebase-admin";

export async function GET(request: Request) {
  try {
    const user = await requireUser(request);

    return Response.json(await userFinance(realtimeDatabase, user.uid));
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireUser(request);
    const body = asRecord(await request.json());
    if (!body) return Response.json({ error: "Informe os dados do saque." }, { status: 400 });

    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return Response.json({ error: "Informe um valor de saque válido." }, { status: 400 });
    }

    const pixKey = String(body.pixKey ?? "").trim();
    const pixType = String(body.pixType ?? "CPF").trim();
    if (!pixKey) {
      return Response.json({ error: "Informe a chave Pix para recebimento." }, { status: 400 });
    }

    const item = await requestWithdrawal(realtimeDatabase, user, { amount, pixKey, pixType });
    return Response.json({ item }, { status: 201 });
  } catch (error) {
    return apiError(error);
  }
}

