import { requireUser } from "@/lib/require-user";
import { apiError, asRecord } from "@/lib/api-response";
import { releaseExpiredOrders } from "@/lib/checkout-service";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { notifyAdmins, notifyCounterparts } from "@/lib/notifications";
import { visibleOffer } from "@/lib/offer-service";
import { transact } from "@/lib/order-service";
import { isProfileComplete } from "@/lib/profile";
import { withReputation } from "@/lib/reputation";

type Context = { params: Promise<{ id: string }> };

async function resolveProductId(request: Request, context?: Context): Promise<string> {
  try {
    if (context?.params) {
      const resolved = await context.params;
      if (resolved?.id) return decodeURIComponent(resolved.id);
    }
  } catch (_) {}

  const segments = new URL(request.url).pathname.split("/").filter(Boolean);
  const prodIdx = segments.indexOf("products");
  if (prodIdx !== -1 && segments[prodIdx + 1] && segments[prodIdx + 1] !== "offers") {
    return decodeURIComponent(segments[prodIdx + 1]);
  }
  return "";
}

export async function GET(request: Request, context: Context) {
  try {
    const productId = await resolveProductId(request, context);
    if (!productId) return Response.json({ error: "ID do produto inválido." }, { status: 400 });

    // O login é opcional: só serve para mostrar ofertas exclusivas a quem as recebeu.
    const uid = await requireUser(request).then((user) => user.uid, () => null);
    await releaseExpiredOrders(realtimeDatabase);
    const snapshot = await realtimeDatabase.ref(`productOffers/${productId}`).get();
    const values = snapshot.val() as Record<string, Record<string, unknown>> | null;

    const all = await withReputation(realtimeDatabase, Object.entries(values ?? {})
      .filter(([, offer]) => visibleOffer(offer, uid))
      .map(([id, { userEmail: _email, ...offer }]) => ({ id, ...offer })));

    // Separa ofertas de venda e ofertas de compra (apenas ativas)
    const sellOffers = all
      .filter((o: any) => o.type === "sell")
      .sort((a: any, b: any) => Number(a.price ?? 0) - Number(b.price ?? 0)); // Menor preço primeiro

    const buyOffers = all
      .filter((o: any) => o.type === "buy")
      .sort((a: any, b: any) => Number(b.price ?? 0) - Number(a.price ?? 0)); // Maior oferta primeiro

    return Response.json({ sellOffers, buyOffers });
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const productId = await resolveProductId(request, context);
    if (!productId) return Response.json({ error: "ID do produto inválido." }, { status: 400 });

    // ── VALIDAÇÃO OBRIGATÓRIA DE CADASTRO COMPLETO ─────────────────────────
    const userSnap = await realtimeDatabase.ref(`users/${user.uid}`).get();
    const userProfile = userSnap.val() as Record<string, unknown> | null;

    if (!isProfileComplete(userProfile)) {
      return Response.json(
        {
          code: "PROFILE_INCOMPLETE",
          error: "Para criar ofertas de compra ou venda, você precisa completar seus dados pessoais e endereço de entrega.",
        },
        { status: 403 }
      );
    }

    const body = asRecord(await request.json());
    if (!body) return Response.json({ error: "Informe os dados da oferta." }, { status: 400 });

    const type = body.type === "buy" ? "buy" : "sell";
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0) {
      return Response.json({ error: "Informe um valor válido maior que zero." }, { status: 400 });
    }

    const freeShipping = Boolean(body.freeShipping);
    const shippingPrice = freeShipping ? 0 : Number(body.shippingPrice ?? 0);
    const condition = String(body.condition ?? "Novo").trim();
    const paymentMethods = Array.isArray(body.paymentMethods)
      ? body.paymentMethods.map(String)
      : ["Pix", "Cartão de Crédito"];
    const notes = String(body.notes ?? "").trim();

    // Obtém nome do produto para manter histórico legível
    const prodSnap = await realtimeDatabase.ref(`products/${productId}/name`).get();
    const productName = prodSnap.val() ?? "Produto";

    const userName = String(userProfile?.name ?? user.email?.split("@")[0] ?? "Vendedor");

    const offerData = {
      productId,
      productName,
      type,
      userId: user.uid,
      userName,
      userEmail: user.email ?? null,
      price,
      freeShipping,
      shippingPrice,
      paymentMethods,
      condition,
      notes,
      status: "active",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Salva na coleção do produto
    const ref = realtimeDatabase.ref(`productOffers/${productId}`).push();
    const offerId = ref.key;
    await ref.set(offerData);

    // Salva também no índice do usuário
    await realtimeDatabase.ref(`userOffers/${user.uid}/${offerId}`).set({
      ...offerData,
      id: offerId,
    });

    if (type === "buy") {
      await realtimeDatabase.ref(`negotiations/${offerId}`).set({
        customerUid: user.uid,
        customerEmail: user.email ?? null,
        productId,
        productName,
        listPrice: Number((await realtimeDatabase.ref(`products/${productId}/price`).get()).val() ?? 0),
        offerPrice: price,
        status: "open",
        createdAt: offerData.createdAt,
        updatedAt: offerData.createdAt,
      });
      await notifyAdmins(realtimeDatabase, "newNegotiations", {
        title: "Nova oferta de compra",
        body: `${userName} quer comprar ${productName}.`,
        link: "/admin/negotiations",
        productId,
      });
    }
    await notifyCounterparts(realtimeDatabase, { productId, productName, type, userId: user.uid, price });

    return Response.json({ item: { id: offerId, ...offerData } }, { status: 201 });
  } catch (error) {
    return apiError(error);
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    const user = await requireUser(request);
    const productId = await resolveProductId(request, context);
    const body = asRecord(await request.json());
    const offerId = String(body?.offerId ?? "");
    if (!productId || !offerId) return Response.json({ error: "Produto e oferta são obrigatórios." }, { status: 400 });

    const price = Number(body?.price);
    if (!Number.isFinite(price) || price <= 0) return Response.json({ error: "Informe um preço válido." }, { status: 400 });
    const freeShipping = Boolean(body?.freeShipping);
    const shippingPrice = Number(body?.shippingPrice ?? 0);
    const result = await transact(realtimeDatabase, `productOffers/${productId}/${offerId}`, (existing) =>
      existing.userId === user.uid && (existing.status == null || existing.status === "active") && !existing.exclusiveTo
        ? {
            ...existing,
            price,
            freeShipping,
            shippingPrice: freeShipping || !Number.isFinite(shippingPrice) ? 0 : Math.max(0, shippingPrice),
            condition: String(body?.condition ?? existing.condition ?? "Novo").trim(),
            notes: String(body?.notes ?? existing.notes ?? "").trim(),
            paymentMethods: Array.isArray(body?.paymentMethods) ? body.paymentMethods.map(String) : existing.paymentMethods ?? [],
            updatedAt: Date.now(),
          }
        : undefined);
    const updated = result.value;
    if (!updated) return Response.json({ error: "Oferta não encontrada." }, { status: 404 });
    if (updated.userId !== user.uid) return Response.json({ error: "Você só pode editar suas próprias ofertas." }, { status: 403 });
    if (!result.committed) return Response.json({ error: "Esta oferta já está em negociação e não pode ser editada." }, { status: 409 });
    await realtimeDatabase.ref(`userOffers/${user.uid}/${offerId}`).set({ ...updated, id: offerId });
    if (updated.type === "buy" && (await realtimeDatabase.ref(`negotiations/${offerId}`).get()).exists()) {
      await realtimeDatabase.ref(`negotiations/${offerId}`).update({ offerPrice: price, updatedAt: Date.now() });
    }
    return Response.json({ item: { id: offerId, ...updated } });
  } catch (error) {
    return apiError(error);
  }
}

