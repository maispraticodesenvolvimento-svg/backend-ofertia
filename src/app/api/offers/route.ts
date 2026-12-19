import { apiError } from "@/lib/api-response";
import { releaseExpiredOrders } from "@/lib/checkout-service";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { withReputation } from "@/lib/reputation";

type Row = Record<string, unknown>;

export async function GET(request: Request) {
  try {
    const type = new URL(request.url).searchParams.get("type");
    await releaseExpiredOrders(realtimeDatabase);
    const [offersSnapshot, productsSnapshot, ordersSnapshot] = await Promise.all([
      realtimeDatabase.ref("productOffers").get(),
      realtimeDatabase.ref("products").get(),
      realtimeDatabase.ref("orders").get(),
    ]);
    const products = (productsSnapshot.val() ?? {}) as Record<string, Row>;
    const grouped = (offersSnapshot.val() ?? {}) as Record<string, Record<string, Row>>;
    const orders = (ordersSnapshot.val() ?? {}) as Record<string, Row>;
    const soldCounts = new Map<string, number>();
    for (const order of Object.values(orders)) {
      if (!["paid", "approved", "shipped", "delivered", "completed"].includes(String(order.status ?? "").toLowerCase())) continue;
      const items = Array.isArray(order.items) ? order.items as Row[] : [];
      for (const item of items) {
        const id = String(item.productId ?? "");
        if (id) soldCounts.set(id, (soldCounts.get(id) ?? 0) + Number(item.quantity ?? 1));
      }
    }
    const offers: Row[] = [];

    for (const [productId, productOffers] of Object.entries(grouped)) {
      const product = products[productId];
      if (!product || product.status !== "active") continue;
      const imageIds = Array.isArray(product.imageIds) ? product.imageIds.map(String) : [];
      const imageId = imageIds[0] ?? (typeof product.imageId === "string" ? product.imageId : "");
      for (const [id, offer] of Object.entries(productOffers ?? {})) {
        if ((offer.status != null && offer.status !== "active") || (offer.type !== "buy" && offer.type !== "sell")) continue;
        if (offer.exclusiveTo != null) continue;
        if (type && type !== "all" && offer.type !== type) continue;
        const publicOffer = { ...offer };
        delete publicOffer.userEmail;
        offers.push({
          ...publicOffer,
          id,
          productId,
          productName: product.name ?? offer.productName ?? "Produto",
          productCategory: product.category ?? "",
          productPrice: Number(product.price ?? 0),
          productStock: Number(product.stock ?? 0),
          productImageId: imageId || null,
          soldCount: soldCounts.get(productId) || Number(product.soldCount ?? product.salesCount ?? 0),
        });
      }
    }

    offers.sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
    const visibleOffers = offers.slice(0, 500);
    const imageIds = [...new Set(visibleOffers.map((offer) => String(offer.productImageId ?? "")).filter(Boolean))];
    const images = new Map<string, string>();
    await Promise.all(imageIds.map(async (id) => {
      const imageSnapshot = await realtimeDatabase.ref(`media/products/${id}/dataUrl`).get();
      const value = imageSnapshot.val();
      if (typeof value === "string") images.set(id, value);
    }));
    return Response.json({
      items: await withReputation(realtimeDatabase, visibleOffers.map((offer) => ({
        ...offer,
        productImage: images.get(String(offer.productImageId ?? "")) ?? null,
      }))),
    });
  } catch (error) {
    return apiError(error);
  }
}
