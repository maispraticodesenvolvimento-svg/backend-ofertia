import { requireAdmin } from "@/lib/require-user";
import { apiError } from "@/lib/api-response";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { sellerUids } from "@/lib/sellers";

export async function GET(request: Request) {
  try {
    await requireAdmin(request);
    const role = new URL(request.url).searchParams.get("role");
    const snapshot = await realtimeDatabase.ref("users").get();
    const values = snapshot.val() as Record<string, Record<string, unknown>> | null;
    // Vendedor é quem já publicou uma oferta de venda, além de quem tem o papel definido.
    const sellers = role === "vendor" ? await sellerUids(realtimeDatabase) : new Set<string>();
    const items = Object.entries(values ?? {})
      .map(([uid, user]): Record<string, unknown> & { uid: string } => ({ uid, ...user }))
      .filter((user) => !role || user.role === role || sellers.has(user.uid))
      .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
    return Response.json({ items });
  } catch (error) {
    return apiError(error);
  }
}
