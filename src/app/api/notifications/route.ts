import { requireUser } from "@/lib/require-user";
import { apiError } from "@/lib/api-response";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { notificationImages } from "@/lib/notifications";

export async function GET(request: Request) {
  try {
    const user = await requireUser(request);
    const snapshot = await realtimeDatabase.ref(`users/${user.uid}/notifications`).get();
    const values = snapshot.val() as Record<string, Record<string, unknown>> | null;
    // As fotos vêm à parte para a lista abrir na hora e a conferência periódica continuar leve.
    if (new URL(request.url).searchParams.get("images") === "true") {
      return Response.json(await notificationImages(realtimeDatabase, values ?? {}));
    }
    const items = Object.entries(values ?? {})
      .map(([id, item]) => ({ id, ...item }))
      .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
    return Response.json({ items });
  } catch (error) {
    return apiError(error);
  }
}
