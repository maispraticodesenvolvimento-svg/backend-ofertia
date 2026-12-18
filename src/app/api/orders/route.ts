import { requireAdmin, requireUser } from "@/lib/require-user";
import { apiError, asRecord } from "@/lib/api-response";
import { releaseExpiredOrders } from "@/lib/checkout-service";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { FreightError, quoteOfferFreight } from "@/lib/melhor-envio";
import { createOrder, orderView, type OrderRole, type Row } from "@/lib/order-service";
import { enabledMethods, paymentMode } from "@/lib/payments";
import { isProfileComplete } from "@/lib/profile";
import { shippingPriceConflict, shippingServiceConflict, validFirebaseKey } from "@/lib/shipping-rules";

// Categoria e primeira imagem de cada produto comprado. Fica fora da listagem
// principal para que os pedidos apareçam sem esperar pelas imagens.
async function orderedProducts(orders: Row[]) {
  const ids = new Set<string>();
  for (const order of orders) {
    if (!Array.isArray(order.items)) continue;
    for (const item of order.items) {
      const id = asRecord(item)?.productId;
      if (typeof id === "string" && id) ids.add(id);
    }
  }
  const entries = await Promise.all([...ids].map(async (id) => {
    const product = asRecord((await realtimeDatabase.ref(`products/${id}`).get()).val());
    if (!product) return null;
    const imageId = Array.isArray(product.imageIds) && product.imageIds.length > 0
      ? product.imageIds[0]
      : product.imageId;
    const image = imageId
      ? (await realtimeDatabase.ref(`media/products/${imageId}/dataUrl`).get()).val()
      : null;
    return [id, { category: product.category ?? null, image: typeof image === "string" ? image : null }] as const;
  }));
  return Object.fromEntries(entries.filter((entry) => entry !== null));
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const admin = params.get("all") === "true";
    const role: OrderRole = admin ? "admin" : params.get("sales") === "true" ? "seller" : "buyer";
    const user = admin ? await requireAdmin(request) : await requireUser(request);
    await releaseExpiredOrders(realtimeDatabase);

    const values = (await realtimeDatabase.ref("orders").get()).val() as Record<string, Row> | null;
    const items = Object.entries(values ?? {})
      .filter(([, order]) => admin || order[role === "seller" ? "sellerUid" : "customerUid"] === user.uid)
      .map(([id, order]) => orderView(id, order, role))
      .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
    if (!admin && params.get("products") === "true") {
      return Response.json({ products: await orderedProducts(items) });
    }
    return Response.json({ items });
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireUser(request);
    const body = asRecord(await request.json());
    const { productId, offerId, shippingServiceId } = body ?? {};
    if (!validFirebaseKey(productId) || !validFirebaseKey(offerId)) {
      return Response.json({ error: "Produto e oferta são obrigatórios." }, { status: 400 });
    }
    if (typeof shippingServiceId !== "string") {
      return Response.json({ error: "Selecione uma opção de frete para continuar." }, { status: 400 });
    }
    if (paymentMode() === "disabled") {
      return Response.json({ error: "O pagamento ainda não está configurado no servidor." }, { status: 503 });
    }
    const methods = enabledMethods((await realtimeDatabase.ref("settings/paymentMethods").get()).val());
    const method = methods.find((entry) => entry.id === body?.paymentMethod);
    if (!method) return Response.json({ error: "Escolha uma forma de pagamento disponível." }, { status: 400 });

    const profile = asRecord((await realtimeDatabase.ref(`users/${user.uid}`).get()).val());
    if (!isProfileComplete(profile)) {
      return Response.json({ code: "PROFILE_INCOMPLETE", error: "Complete seus dados e endereço para comprar." }, { status: 403 });
    }

    await releaseExpiredOrders(realtimeDatabase);
    const offer = asRecord((await realtimeDatabase.ref(`productOffers/${productId}/${offerId}`).get()).val());
    if (!offer || offer.type !== "sell" || (offer.status != null && offer.status !== "active") ||
        (offer.exclusiveTo != null && offer.exclusiveTo !== user.uid)) {
      return Response.json({ error: "A oferta selecionada não está mais disponível." }, { status: 409 });
    }

    const quote = await quoteOfferFreight({ buyerUid: user.uid, productId, offerId, quantity: 1, fresh: true });
    const selected = quote.options.find((option) => option.id === shippingServiceId);
    if (!selected) return Response.json(shippingServiceConflict(quote.options), { status: 409 });
    const freeShipping = offer.freeShipping === true;
    const conflict = shippingPriceConflict(body?.acceptedShippingPrice, selected, freeShipping, quote.options);
    if (conflict) return Response.json(conflict, { status: 409 });

    const order = await createOrder(realtimeDatabase, {
      buyer: { uid: user.uid, email: user.email },
      productId,
      offerId,
      expectedPrice: Number(offer.price),
      paymentMethod: method.id,
      shipping: {
        serviceId: selected.id,
        serviceName: selected.name,
        company: selected.company,
        carrierPrice: selected.price,
        shippingPrice: freeShipping ? 0 : selected.price,
        deliveryTime: selected.deliveryTime,
        fromPostalCode: quote.fromPostalCode,
        toPostalCode: quote.toPostalCode,
        freeShipping,
      },
      deliveryAddress: {
        ...asRecord(profile?.address),
        name: profile?.name ?? "",
        phone: profile?.phone ?? "",
        document: profile?.document ?? "",
      },
    });
    return Response.json({ item: order }, { status: 201 });
  } catch (error) {
    if (error instanceof FreightError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    return apiError(error);
  }
}
