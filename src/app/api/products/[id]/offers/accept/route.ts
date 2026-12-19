import { apiError, asRecord } from "@/lib/api-response";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { acceptBuyOffer } from "@/lib/offer-service";
import { isProfileComplete } from "@/lib/profile";
import { requireUser } from "@/lib/require-user";
import { validFirebaseKey } from "@/lib/shipping-rules";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const { id } = await context.params;
    const offerId = asRecord(await request.json())?.offerId;
    if (!validFirebaseKey(id) || !validFirebaseKey(offerId)) {
      return Response.json({ error: "Produto e oferta são obrigatórios." }, { status: 400 });
    }
    const profile = asRecord((await realtimeDatabase.ref(`users/${user.uid}`).get()).val());
    if (!isProfileComplete(profile)) {
      return Response.json({ code: "PROFILE_INCOMPLETE", error: "Complete seus dados e endereço para vender." }, { status: 403 });
    }
    const seller = { uid: user.uid, email: user.email, name: String(profile?.name) };
    return Response.json({ item: await acceptBuyOffer(realtimeDatabase, seller, id, offerId) }, { status: 201 });
  } catch (error) {
    return apiError(error);
  }
}
