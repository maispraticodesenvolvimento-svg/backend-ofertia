import { realtimeDatabase } from "@/lib/firebase-admin";
import { asRecord } from "@/lib/api-response";
import { quoteOfferFreight } from "@/lib/melhor-envio";
import { allowPublicShipping } from "@/lib/shipping-rate-limit";
import { createPublicShippingHandler } from "@/lib/public-shipping";

export const POST = createPublicShippingHandler({
  allowRequest: allowPublicShipping,
  async productIsActive(productId) {
    const snapshot = await realtimeDatabase.ref(`products/${productId}/status`).get();
    return snapshot.val() === "active";
  },
  async readOffers(productId) {
    const snapshot = await realtimeDatabase.ref(`productOffers/${productId}`).get();
    return asRecord(snapshot.val()) ?? {};
  },
  async quoteOffer(productId, offerId, destinationPostalCode) {
    return quoteOfferFreight({ productId, offerId, destinationPostalCode });
  },
});
