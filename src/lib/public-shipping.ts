import { activeSellOfferIds, cleanPostalCode, validFirebaseKey, validPostalCode } from "./shipping-rules";
import type { ShippingOption } from "./shipping-rules";

type Quote = { options: ShippingOption[] };
type Dependencies = {
  allowRequest: (request: Request) => Promise<boolean>;
  productIsActive: (productId: string) => Promise<boolean>;
  readOffers: (productId: string) => Promise<Record<string, unknown>>;
  quoteOffer: (productId: string, offerId: string, postalCode: string) => Promise<Quote>;
};

export function createPublicShippingHandler(deps: Dependencies) {
  return async (request: Request): Promise<Response> => {
    try {
      if (!await deps.allowRequest(request)) {
        return Response.json({ error: "Muitas consultas. Tente novamente em instantes." }, { status: 429 });
      }
      let body: Record<string, unknown>;
      try {
        const raw = await request.json();
        body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
      } catch {
        return Response.json({ error: "Requisição inválida." }, { status: 400 });
      }
      const productId = body.productId;
      const postalCode = cleanPostalCode(body.destinationPostalCode);
      const offset = Number(body.offset ?? 0);
      if (!validFirebaseKey(productId) || !validPostalCode(postalCode) ||
          !Number.isInteger(offset) || offset < 0 || offset > 500) {
        return Response.json({ error: "Informe produto e CEP válidos." }, { status: 400 });
      }
      if (!await deps.productIsActive(productId)) {
        return Response.json({ error: "Produto indisponível para cotação." }, { status: 404 });
      }
      const allOfferIds = activeSellOfferIds(await deps.readOffers(productId));
      if (allOfferIds.length > 500) {
        return Response.json({ error: "Muitas ofertas para consultar de uma vez." }, { status: 413 });
      }
      const offerIds = allOfferIds.slice(offset, offset + 10);
      const items: Record<string, unknown>[] = [];
      for (let index = 0; index < offerIds.length; index += 3) {
        items.push(...await Promise.all(offerIds.slice(index, index + 3).map(async (offerId) => {
          try {
            const quote = await deps.quoteOffer(productId, offerId, postalCode);
            return { offerId, options: quote.options };
          } catch (error) {
            const status = error && typeof error === "object" && "status" in error
              ? Number((error as { status: unknown }).status) : 500;
            return {
              offerId,
              options: [],
              error: status === 422 && error instanceof Error
                ? error.message
                : status === 429
                  ? "Muitas consultas em andamento. Tente novamente em instantes."
                  : "Não foi possível calcular o frete para esta oferta.",
              code: status === 429 ? "RATE_LIMITED" : "UNAVAILABLE",
            };
          }
        })));
      }
      const limited = items.length > 0 && items.every((item) => item.code === "RATE_LIMITED");
      return Response.json({ items, nextOffset: offset + 10 < allOfferIds.length ? offset + 10 : null },
        { status: limited ? 429 : 200 });
    } catch {
      return Response.json({ error: "Não foi possível consultar o frete agora." }, { status: 503 });
    }
  };
}
