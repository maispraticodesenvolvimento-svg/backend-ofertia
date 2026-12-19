import { apiError, asRecord } from "@/lib/api-response";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { requireUser } from "@/lib/require-user";
import { validFirebaseKey } from "@/lib/shipping-rules";

const pathFor = (uid: string) => `userFavorites/${uid}`;

/** Com ?ids=true devolve só os IDs; sem isso, os produtos com a primeira imagem. */
export async function GET(request: Request) {
  try {
    const user = await requireUser(request);
    const saved = ((await realtimeDatabase.ref(pathFor(user.uid)).get()).val() ?? {}) as Record<string, number>;
    const ids = Object.keys(saved).sort((a, b) => saved[b] - saved[a]);
    if (new URL(request.url).searchParams.get("ids") === "true") return Response.json({ ids });

    const items = await Promise.all(ids.map(async (id) => {
      const product = asRecord((await realtimeDatabase.ref(`products/${id}`).get()).val());
      if (!product) return null;
      const imageId = Array.isArray(product.imageIds) && product.imageIds.length ? product.imageIds[0] : product.imageId;
      const image = imageId ? (await realtimeDatabase.ref(`media/products/${imageId}/dataUrl`).get()).val() : null;
      return {
        id,
        name: product.name ?? "Produto",
        category: product.category ?? null,
        price: Number(product.price ?? 0),
        available: product.status === "active",
        image: typeof image === "string" ? image : null,
        favoritedAt: saved[id],
      };
    }));
    return Response.json({ items: items.filter((item) => item !== null) });
  } catch (error) {
    return apiError(error);
  }
}

async function productIdFrom(request: Request) {
  const id = asRecord(await request.json())?.productId;
  return validFirebaseKey(id) ? id : null;
}

export async function PUT(request: Request) {
  try {
    const user = await requireUser(request);
    const productId = await productIdFrom(request);
    if (!productId || !(await realtimeDatabase.ref(`products/${productId}/name`).get()).exists()) {
      return Response.json({ error: "Produto não encontrado." }, { status: 404 });
    }
    await realtimeDatabase.ref(`${pathFor(user.uid)}/${productId}`).set(Date.now());
    return Response.json({ ok: true });
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await requireUser(request);
    const productId = await productIdFrom(request);
    if (!productId) return Response.json({ error: "Informe o produto." }, { status: 400 });
    await realtimeDatabase.ref(`${pathFor(user.uid)}/${productId}`).remove();
    return Response.json({ ok: true });
  } catch (error) {
    return apiError(error);
  }
}
