import Stripe from "stripe";
import { firstItem, type Row } from "./order-service";

export type PaymentMode = "stripe" | "mock" | "disabled";

/**
 * Com STRIPE_SECRET_KEY usa a Stripe de verdade. Sem ela, simula o pagamento.
 * Em produção a simulação precisa ser ligada com PAYMENTS_MOCK=true, para que a
 * falta da chave nunca permita "comprar" sem pagar.
 */
export function paymentMode(env: Record<string, string | undefined> = process.env): PaymentMode {
  if (env.STRIPE_SECRET_KEY?.trim()) return "stripe";
  if (env.PAYMENTS_MOCK === "true") return "mock";
  if (env.PAYMENTS_MOCK === "false") return "disabled";
  return env.NODE_ENV === "production" ? "disabled" : "mock";
}

let client: Stripe | undefined;

export function stripeClient(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new Error("STRIPE_SECRET_KEY não configurada.");
  return client ??= new Stripe(key);
}

export type StripeMethod = "card" | "pix" | "boleto";

export const PAYMENT_METHODS: { id: string; name: string; subtitle: string; stripe: StripeMethod }[] = [
  { id: "pix", name: "Pix", subtitle: "Aprovação em instantes", stripe: "pix" },
  { id: "credit_card", name: "Cartão de Crédito", subtitle: "Pagamento seguro", stripe: "card" },
  { id: "boleto", name: "Boleto", subtitle: "Confirmação em até 3 dias úteis", stripe: "boleto" },
];

/** Formas ligadas pelo admin. Sem nenhuma escolha válida, Pix e cartão. */
export function enabledMethods(saved: unknown) {
  const ids = new Set((Array.isArray(saved) ? saved : Object.values((saved ?? {}) as Row))
    .map((method) => String((method as Row | null)?.id ?? "")));
  const enabled = PAYMENT_METHODS.filter((method) => ids.has(method.id));
  return enabled.length ? enabled : PAYMENT_METHODS.slice(0, 2);
}

export const cents = (value: unknown) => Math.round(Number(value) * 100);

export async function createCheckoutSession(
  order: Row,
  orderId: string,
  returnUrl: string,
  stripe: Stripe = stripeClient(),
) {
  const item = firstItem(order);
  const shipping = (order.shipping ?? {}) as Row;
  const method = PAYMENT_METHODS.find((entry) => entry.id === (order.payment as Row | undefined)?.method);
  const line = (name: string, amount: unknown, quantity: number) => ({
    quantity,
    price_data: { currency: "brl", unit_amount: cents(amount), product_data: { name } },
  });
  return stripe.checkout.sessions.create({
    mode: "payment",
    allowed_payment_method_types: [method?.stripe ?? "card"],
    line_items: [
      line(String(item.name), item.unitPrice, Number(item.quantity ?? 1)),
      ...(cents(shipping.shippingPrice ?? 0) > 0
        ? [line(`Frete ${shipping.company ?? ""}`.trim(), shipping.shippingPrice, 1)]
        : []),
    ],
    ...(order.customerEmail ? { customer_email: String(order.customerEmail) } : {}),
    client_reference_id: orderId,
    metadata: { orderId },
    payment_intent_data: { metadata: { orderId } },
    // A Stripe exige no mínimo 30 minutos.
    expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
    success_url: `${returnUrl}?retorno=sucesso`,
    cancel_url: `${returnUrl}?retorno=cancelado`,
  });
}

export const paymentIntentId = (session: Stripe.Checkout.Session) =>
  typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;
