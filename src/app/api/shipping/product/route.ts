import { realtimeDatabase } from "@/lib/firebase-admin";
import { asRecord, apiError } from "@/lib/api-response";
import { FreightError, quoteOfferFreight } from "@/lib/melhor-envio";
import { allowPublicShipping } from "@/lib/shipping-rate-limit";
import { cleanPostalCode, validPostalCode } from "@/lib/shipping-rules";

export async function POST(request: Request) {
  try {
    if (!await allowPublicShipping(request)) {
      return Response.json({ error: "Muitas consultas. Tente novamente em instantes." }, { status: 429 });
    }
    const body = asRecord(await request.json());
    const productId = body?.productId;
    const destinationPostalCode = cleanPostalCode(body?.destinationPostalCode);
    if (typeof productId !== "string" || !productId || productId.length > 128 ||
        !validPostalCode(destinationPostalCode)) {
      return Response.json({ error: "Informe produto e CEP válidos." }, { status: 400 });
    }
    const snapshot = await realtimeDatabase.ref(`productOffers/${productId}`).get();
    const values = asRecord(snapshot.val()) ?? {};
    const offerIds = Object.entries(values)
      .filter(([, value]) => {
        const offer = asRecord(value);
        return offer?.type === "sell" && (offer.status == null || offer.status === "active");
      })
      .map(([id]) => id)
      .slice(0, 12);
    const items: Record<string, unknown>[] = [];
    for (let index = 0; index < offerIds.length; index += 3) {
      const batch = offerIds.slice(index, index + 3);
      items.push(...await Promise.all(batch.map(async (offerId) => {
        try {
          const quote = await quoteOfferFreight({ productId, offerId, destinationPostalCode });
          return { offerId, options: quote.options };
        } catch (error) {
          return {
            offerId,
            options: [],
            error: error instanceof FreightError && error.status === 422
              ? error.message
              : "Não foi possível calcular o frete para esta oferta.",
          };
        }
      })));
    }
    return Response.json({ items, toPostalCode: destinationPostalCode });
  } catch (error) {
    return apiError(error);
  }
}
