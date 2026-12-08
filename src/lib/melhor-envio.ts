import { realtimeDatabase } from "@/lib/firebase-admin";
import { asRecord } from "@/lib/api-response";
import { melhorEnvioBaseUrl } from "@/lib/melhor-envio-config";
import { melhorEnvioAccessToken } from "@/lib/melhor-envio-oauth";
import { createHash } from "node:crypto";
import { allowProviderShipping } from "@/lib/shipping-rate-limit";
import { cachedShippingOptions } from "@/lib/shipping-cache";
import { cleanPostalCode, normalizeShippingOptions, shippingCacheKey } from "@/lib/shipping-rules";
import type { ShippingOption } from "@/lib/shipping-rules";

export class FreightError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "FreightError";
  }
}

export type FreightOption = ShippingOption;

function postalCode(value: unknown): string {
  return cleanPostalCode(value);
}

function numeric(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

export async function quoteOfferFreight(args: {
  buyerUid?: string;
  productId: string;
  offerId: string;
  destinationPostalCode?: string;
  quantity?: number;
  fresh?: boolean;
}): Promise<{
  fromPostalCode: string;
  toPostalCode: string;
  options: FreightOption[];
}> {
  const [productSnap, offerSnap, buyerSnap] = await Promise.all([
    realtimeDatabase.ref(`products/${args.productId}`).get(),
    realtimeDatabase.ref(`productOffers/${args.productId}/${args.offerId}`).get(),
    args.buyerUid ? realtimeDatabase.ref(`users/${args.buyerUid}`).get() : Promise.resolve(null),
  ]);

  const product = asRecord(productSnap.val());
  const offer = asRecord(offerSnap.val());
  const buyer = asRecord(buyerSnap?.val());
  if (!product || product.status !== "active") {
    throw new FreightError("Produto indisponível para cotação.", 404);
  }
  if (!offer || offer.type !== "sell" || (offer.status != null && offer.status !== "active")) {
    throw new FreightError("Oferta de venda não encontrada ou indisponível.", 404);
  }
  if (args.buyerUid && typeof offer.userId === "string" && offer.userId === args.buyerUid) {
    throw new FreightError("Você não pode comprar a própria oferta. Entre com outra conta para continuar.", 422);
  }
  if (typeof offer.userId !== "string" || offer.userId.length === 0) {
    throw new FreightError("Não foi possível identificar o endereço do vendedor.", 422);
  }

  const sellerSnap = await realtimeDatabase.ref(`users/${offer.userId}`).get();
  const seller = asRecord(sellerSnap.val());
  const sellerAddress = asRecord(seller?.address);
  const buyerAddress = asRecord(buyer?.address);
  const fromPostalCode = postalCode(sellerAddress?.cep);
  const toPostalCode = postalCode(args.destinationPostalCode || buyerAddress?.cep);
  if (fromPostalCode.length !== 8) {
    throw new FreightError("O vendedor precisa cadastrar um CEP válido no perfil.", 422);
  }
  if (toPostalCode.length !== 8) {
    throw new FreightError("Informe um CEP de entrega válido.", 422);
  }

  const width = numeric(product.width);
  const height = numeric(product.height);
  const length = numeric(product.length);
  const weight = numeric(product.weight);
  if ([width, height, length, weight].some((value) => !Number.isFinite(value) || value <= 0)) {
    throw new FreightError(
      "Este produto ainda não tem peso e dimensões de embalagem válidos. Peça ao administrador para atualizar o cadastro do produto.",
      422,
    );
  }

  const token = await melhorEnvioAccessToken();
  if (!token) {
    throw new FreightError("A integração do Melhor Envio ainda não está configurada no servidor.", 503);
  }

  const baseUrl = melhorEnvioBaseUrl();
  const userAgent = process.env.MELHORENVIO_USER_AGENT || "Ofertia (maispraticodesenvolvimento@gmail.com)";
  const quantity = args.quantity ?? 1;
  const key = shippingCacheKey({
    baseUrl,
    account: createHash("sha256").update(token).digest("hex"),
    from: fromPostalCode,
    to: toPostalCode,
    productId: args.productId,
    width,
    height,
    length,
    weight,
    insuranceValue: Number(offer.price),
    quantity,
  });
  const options = await cachedShippingOptions(key, async () => {
  if (!await allowProviderShipping()) {
    throw new FreightError("Muitas cotações em andamento. Tente novamente em instantes.", 429);
  }
  const response = await fetch(`${baseUrl}/api/v2/me/shipment/calculate`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": userAgent,
    },
    body: JSON.stringify({
      from: { postal_code: fromPostalCode },
      to: { postal_code: toPostalCode },
      products: [{
        id: args.productId,
        width,
        height,
        length,
        weight,
        insurance_value: Number(offer.price),
        quantity,
      }],
      options: { receipt: false, own_hand: false },
    }),
    signal: AbortSignal.timeout(15000),
  });

  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new FreightError(
        "O Melhor Envio recusou o token de acesso. Confira se MELHORENVIO_API_TOKEN contém um access token OAuth válido e se ele pertence ao mesmo ambiente configurado em MELHORENVIO_BASE_URL (Sandbox ou Produção). Tokens OAuth expiram após 30 dias.",
        502,
      );
    }
    const body = asRecord(payload);
    const providerMessage = body?.message ?? body?.error;
    throw new FreightError(
      typeof providerMessage === "string"
        ? `O Melhor Envio não conseguiu calcular o frete: ${providerMessage}`
        : `O Melhor Envio não conseguiu calcular o frete (HTTP ${response.status}).`,
      502,
    );
  }

  const options = normalizeShippingOptions(payload);

  if (options.length === 0) {
    throw new FreightError("O Melhor Envio não retornou opções de frete para este endereço.", 422);
  }

  return options;
  }, args.fresh);
  return { fromPostalCode, toPostalCode, options };
}
