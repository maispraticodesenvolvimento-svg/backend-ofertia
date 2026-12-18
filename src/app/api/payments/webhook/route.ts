import type Stripe from "stripe";
import { applySession } from "@/lib/checkout-service";
import { realtimeDatabase } from "@/lib/firebase-admin";
import { OrderError } from "@/lib/order-service";
import { stripeClient } from "@/lib/payments";

export const runtime = "nodejs";

/** Avisos da Stripe. A assinatura garante que vieram mesmo dela. */
export async function POST(request: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret || !process.env.STRIPE_SECRET_KEY?.trim()) {
    return Response.json({ error: "Webhook não configurado." }, { status: 503 });
  }

  let event: Stripe.Event;
  try {
    event = stripeClient().webhooks.constructEvent(
      await request.text(), request.headers.get("stripe-signature") ?? "", secret);
  } catch {
    return Response.json({ error: "Assinatura inválida." }, { status: 400 });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
      case "checkout.session.expired":
        await applySession(realtimeDatabase, event.data.object);
        break;
      case "checkout.session.async_payment_failed":
        await applySession(realtimeDatabase, event.data.object, undefined, true);
        break;
    }
    return Response.json({ received: true });
  } catch (error) {
    // Pedido inexistente não se resolve repetindo; nos demais erros a Stripe tenta de novo.
    if (error instanceof OrderError && error.status === 404) return Response.json({ received: true });
    console.error("Falha ao processar aviso da Stripe:", error);
    return Response.json({ error: "Não foi possível processar o aviso." }, { status: 500 });
  }
}
