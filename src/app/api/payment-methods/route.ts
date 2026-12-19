import { apiError } from "@/lib/api-response";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { enabledMethods, paymentMode } from "@/lib/payments";

/** Público: formas de pagamento ligadas pelo admin. */
export async function GET() {
  try {
    const saved = (await realtimeDatabase.ref("settings/paymentMethods").get()).val();
    return Response.json({
      items: enabledMethods(saved).map(({ id, name, subtitle }) => ({ id, name, subtitle })),
      mode: paymentMode(),
    });
  } catch (error) {
    return apiError(error);
  }
}
