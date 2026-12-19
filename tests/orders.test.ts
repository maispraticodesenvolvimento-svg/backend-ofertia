import assert from "node:assert/strict";
import test from "node:test";
import type Stripe from "stripe";
import { applySession, cancelUnpaid, refundOrder, releaseExpiredOrders, startPayment, syncPayment } from "../src/lib/checkout-service";
import { requestWithdrawal, userFinance } from "../src/lib/finance";
import { acceptBuyOffer, removeOffer, visibleOffer } from "../src/lib/offer-service";
import { advanceOrder, createOrder, markPaid, orderView, type Row } from "../src/lib/order-service";
import { enabledMethods, paymentMode } from "../src/lib/payments";
import { fakeDatabase } from "./fake-db";

const DAY = 24 * 60 * 60 * 1000;
const status = (code: number) => (error: unknown) => (error as { status?: number }).status === code;

function market(extra: Row = {}) {
  return fakeDatabase({
    products: { p1: { name: "Celular", status: "active", stock: 2, price: 120 } },
    productOffers: { p1: {
      s1: { type: "sell", status: "active", userId: "seller", userName: "Sara", price: 100, productName: "Celular", productId: "p1" },
      b1: { type: "buy", status: "active", userId: "buyer", userEmail: "b@x", price: 80, productName: "Celular", productId: "p1" },
    } },
    userOffers: {
      seller: { s1: { type: "sell", status: "active", price: 100, productId: "p1", productName: "Celular" } },
      buyer: { b1: { type: "buy", status: "active", price: 80, productId: "p1", productName: "Celular" } },
    },
    users: { admin: { role: "admin" }, buyer: { role: "buyer" } },
    settings: { payments: { feePercent: 10, payoutDays: 7 } },
    ...extra,
  });
}

const order = (db: ReturnType<typeof market>["db"], overrides: Partial<Parameters<typeof createOrder>[1]> = {}) => createOrder(db, {
  buyer: { uid: "buyer", email: "b@x" },
  productId: "p1",
  offerId: "s1",
  expectedPrice: 100,
  shipping: { shippingPrice: 20, carrierPrice: 20, freeShipping: false, company: "Correios" },
  paymentMethod: "pix",
  deliveryAddress: { street: "Rua A", name: "Bia", document: "123" },
  ...overrides,
});

function fakeStripe() {
  const sessions = new Map<string, any>();
  const refunds: any[] = [];
  const created: any[] = [];
  const stripe = {
    checkout: { sessions: {
      create: async (input: any) => {
        created.push(input);
        const id = `cs_${created.length}`;
        sessions.set(id, {
          id, url: `https://stripe.test/${id}`, status: "open", payment_status: "unpaid", currency: "brl",
          amount_total: input.line_items.reduce((t: number, l: any) => t + l.quantity * l.price_data.unit_amount, 0),
          metadata: input.metadata, expires_at: input.expires_at, payment_intent: null,
        });
        return { ...sessions.get(id) };
      },
      retrieve: async (id: string) => ({ ...sessions.get(id) }),
      expire: async (id: string) => Object.assign(sessions.get(id), { status: "expired" }),
    } },
    refunds: { create: async (input: any) => { refunds.push(input); return {}; } },
  } as unknown as Stripe;
  return { stripe, sessions, refunds, created };
}

test("criar reserva oferta e estoque; segundo comprador não leva a mesma oferta", async () => {
  const { db, read } = market();
  const created = await order(db);
  assert.equal(created.total, 120);
  assert.equal(read("products/p1/stock"), 1);
  assert.equal(read("productOffers/p1/s1/status"), "reserved");
  assert.equal(read("userOffers/seller/s1/status"), "reserved");
  await assert.rejects(order(db, { buyer: { uid: "outro" } }), status(409));
  assert.equal(read("products/p1/stock"), 1);
});

test("dois compradores simultâneos: só um pedido é criado", async () => {
  const { db, read } = market();
  const results = await Promise.allSettled([order(db), order(db, { buyer: { uid: "outro" } })]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(Object.keys(read("orders")).length, 1);
  assert.equal(read("products/p1/stock"), 1);
});

test("sem estoque, preço alterado e própria oferta são recusados sem deixar reserva", async () => {
  const { db, read, write } = market();
  await assert.rejects(order(db, { expectedPrice: 90 }), status(409));
  await assert.rejects(order(db, { buyer: { uid: "seller" } }), status(409));
  write("products/p1/stock", 0);
  await assert.rejects(order(db), status(409));
  assert.equal(read("productOffers/p1/s1/status"), "active");
  assert.equal(read("orders"), null);
});

test("pagamento marca vendido, calcula a taxa e notifica uma única vez", async () => {
  const { db, read } = market();
  const { id } = await order(db);
  assert.equal(await markPaid(db, id, { provider: "mock", reference: null }), "paid");
  assert.equal(await markPaid(db, id, { provider: "mock", reference: null }), "already");
  const paid = read(`orders/${id}`);
  assert.equal(paid.status, "paid");
  assert.equal(paid.platformFee, 10);
  assert.equal(paid.sellerNet, 90);
  assert.equal(read("productOffers/p1/s1/status"), "sold");
  assert.equal(read("pendingOrders"), null);
  const titles = (uid: string) => Object.values(read(`users/${uid}/notifications`) as Record<string, Row>).map((n) => n.title);
  assert.deepEqual(titles("seller"), ["Você vendeu!"]);
  assert.deepEqual(titles("buyer"), ["Pedido criado", "Pagamento aprovado"]);
  assert.deepEqual(titles("admin"), ["Novo pedido pago"]);
});

test("cancelar devolve estoque e oferta; pedido pago não é cancelado pelo comprador", async () => {
  const { db, read } = market();
  const first = await order(db);
  await cancelUnpaid(db, first.id, "Desisti.");
  assert.equal(read("products/p1/stock"), 2);
  assert.equal(read("productOffers/p1/s1/status"), "active");
  const second = await order(db);
  await markPaid(db, second.id, { provider: "mock", reference: null });
  await assert.rejects(cancelUnpaid(db, second.id, "Desisti."), status(409));
  assert.equal(read("products/p1/stock"), 1);
});

test("reserva vencida volta ao catálogo e a válida permanece", async () => {
  const { db, read, write } = market();
  const { id } = await order(db);
  await releaseExpiredOrders(db);
  assert.equal(read(`orders/${id}/status`), "pending");
  write(`pendingOrders/${id}/expiresAt`, 1);
  await releaseExpiredOrders(db);
  assert.equal(read(`orders/${id}/status`), "cancelled");
  assert.equal(read("products/p1/stock"), 2);
});

test("envio e entrega respeitam o papel e a ordem", async () => {
  const { db, read } = market();
  const { id } = await order(db);
  await assert.rejects(advanceOrder(db, id, "seller", "ship"), status(409));
  await markPaid(db, id, { provider: "mock", reference: null });
  await assert.rejects(advanceOrder(db, id, "buyer", "ship"), status(403));
  await advanceOrder(db, id, "seller", "ship", "BR123");
  await assert.rejects(advanceOrder(db, id, "seller", "deliver"), status(403));
  await advanceOrder(db, id, "buyer", "deliver");
  assert.equal(read(`orders/${id}/status`), "delivered");
  assert.equal(read(`orders/${id}/trackingCode`), "BR123");
});

test("vendedor só vê o endereço após o pagamento e nunca e-mail ou documento", () => {
  const base = { status: "pending", customerEmail: "b@x", deliveryAddress: { street: "Rua A", document: "123" }, payment: { method: "pix", reference: "pi" } };
  assert.equal(orderView("o", base, "seller").deliveryAddress, undefined);
  const paid = orderView("o", { ...base, status: "paid" }, "seller");
  assert.deepEqual(paid.deliveryAddress, { street: "Rua A" });
  assert.ok(!JSON.stringify(paid).match(/b@x|123|"pi"/));
});

test("Stripe: cobra o total em centavos, reaproveita a sessão e confirma na volta", async () => {
  const { db, read } = market();
  const { stripe, sessions, created } = fakeStripe();
  const { id } = await order(db);
  const url = `https://site/#/buyer/order/${id}`;
  const first = await startPayment(db, id, url, stripe);
  assert.equal((await startPayment(db, id, url, stripe)).url, first.url);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].line_items.map((l: any) => l.price_data.unit_amount), [10000, 2000]);
  assert.deepEqual(created[0].allowed_payment_method_types, ["pix"]);
  assert.equal(created[0].success_url, `${url}?retorno=sucesso`);
  await syncPayment(db, id, stripe);
  assert.equal(read(`orders/${id}/status`), "pending");
  Object.assign(sessions.get("cs_1"), { status: "complete", payment_status: "paid", payment_intent: "pi_1" });
  await syncPayment(db, id, stripe);
  assert.equal(read(`orders/${id}/status`), "paid");
  assert.equal(read(`orders/${id}/payment/reference`), "pi_1");
});

test("Stripe: dois cliques simultâneos deixam só uma sessão pagável", async () => {
  const { db } = market();
  const { stripe, sessions } = fakeStripe();
  const { id } = await order(db);
  const results = await Promise.all([startPayment(db, id, "https://x", stripe), startPayment(db, id, "https://x", stripe)]);
  assert.equal(results[0].url, results[1].url);
  assert.equal([...sessions.values()].filter((s) => s.status === "open").length, 1);
});

test("Stripe: valor divergente não aprova; pagamento após cancelamento é estornado", async () => {
  const { db, read } = market();
  const { stripe, refunds } = fakeStripe();
  const { id } = await order(db);
  const session = { id: "cs_x", payment_status: "paid", status: "complete", currency: "brl", amount_total: 1, payment_intent: "pi_9", metadata: { orderId: id } } as unknown as Stripe.Checkout.Session;
  await assert.rejects(applySession(db, session, stripe));
  assert.equal(read(`orders/${id}/status`), "pending");
  await cancelUnpaid(db, id, "Desisti.", stripe);
  await applySession(db, { ...session, amount_total: 12000 }, stripe);
  assert.equal(read(`orders/${id}/status`), "cancelled");
  assert.deepEqual(refunds, [{ payment_intent: "pi_9" }]);
});

test("Stripe: boleto emitido não é cancelado quando a reserva vence", async () => {
  const { db, read, write } = market();
  const { stripe, sessions } = fakeStripe();
  const { id } = await order(db, { paymentMethod: "boleto" });
  await startPayment(db, id, "https://x", stripe);
  Object.assign(sessions.get("cs_1"), { status: "complete" });
  write(`pendingOrders/${id}/expiresAt`, 1);
  await releaseExpiredOrders(db, stripe);
  assert.equal(read(`orders/${id}/status`), "pending");
  assert.equal(read(`orders/${id}/payment/status`), "processing");
  await applySession(db, sessions.get("cs_1"), stripe, true);
  assert.equal(read(`orders/${id}/status`), "cancelled");
});

test("estorno do admin devolve o dinheiro e tira a venda do saldo", async () => {
  const { db, read } = market();
  const { stripe, refunds } = fakeStripe();
  const { id } = await order(db);
  await markPaid(db, id, { provider: "stripe", reference: "pi_5" });
  await refundOrder(db, id, "Cancelado.", stripe);
  assert.deepEqual(refunds, [{ payment_intent: "pi_5" }]);
  assert.equal(read(`orders/${id}/payment/status`), "refunded");
  assert.equal((await userFinance(db, "seller")).finance.totalSold, 0);
});

test("saldo é liberado após o prazo e saques simultâneos não o ultrapassam", async () => {
  const { db, read, write } = market();
  const { id } = await order(db);
  await markPaid(db, id, { provider: "mock", reference: null });
  let { finance } = await userFinance(db, "seller");
  assert.equal(finance.availableBalance, 0);
  assert.equal(finance.pendingBalance, 90);
  write(`orders/${id}/paidAt`, Date.now() - 8 * DAY);
  const pix = { amount: 60, pixKey: "chave", pixType: "email" };
  const results = await Promise.allSettled([requestWithdrawal(db, { uid: "seller" }, pix), requestWithdrawal(db, { uid: "seller" }, pix)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  ({ finance } = await userFinance(db, "seller"));
  assert.equal(finance.availableBalance, 30);
  const [withdrawalId] = Object.keys(read("userWithdrawals/seller"));
  write(`userWithdrawals/seller/${withdrawalId}/status`, "rejected");
  assert.equal((await userFinance(db, "seller")).finance.availableBalance, 90);
});

test("oferta alheia não é removida; reservada também não", async () => {
  const { db, read, write } = market();
  await assert.rejects(removeOffer(db, "invasor", "s1"), status(404));
  // Mesmo que o invasor tenha um registro com o mesmo ID, o dono é conferido no catálogo.
  write("userOffers/invasor/s1", { productId: "p1", type: "sell" });
  await assert.rejects(removeOffer(db, "invasor", "s1"), status(403));
  assert.equal(read("productOffers/p1/s1/status"), "active");
  await order(db);
  await assert.rejects(removeOffer(db, "seller", "s1"), status(409));
  await removeOffer(db, "buyer", "b1");
  assert.equal(read("productOffers/p1/b1"), null);
});

test("aceitar oferta de compra cria venda exclusiva que só o comprador paga", async () => {
  const { db, read } = market();
  await assert.rejects(acceptBuyOffer(db, { uid: "buyer", name: "Bia" }, "p1", "b1"), status(409));
  const offer = await acceptBuyOffer(db, { uid: "seller", name: "Sara" }, "p1", "b1");
  await assert.rejects(acceptBuyOffer(db, { uid: "outro", name: "O" }, "p1", "b1"), status(409));
  const [notice] = Object.values(read("users/buyer/notifications") as Record<string, Row>);
  assert.equal(notice.link, "/buyer/checkout/offer/p1/b1");
  assert.equal(visibleOffer(offer, null), false);
  assert.equal(visibleOffer(offer, "buyer"), true);
  const request = { offerId: String(offer.id), expectedPrice: 80 };
  await assert.rejects(order(db, { ...request, buyer: { uid: "outro" } }), status(409));
  const created = await order(db, request);
  assert.equal(created.buyOfferId, "b1");
  await markPaid(db, created.id, { provider: "mock", reference: null });
  assert.equal(read("negotiations/b1/status"), "completed");
  assert.equal(read("userOffers/buyer/b1/status"), "completed");
});

test("vendedor que desiste da venda reservada encerra a oferta do comprador", async () => {
  const { db, read } = market();
  const offer = await acceptBuyOffer(db, { uid: "seller", name: "Sara" }, "p1", "b1");
  await removeOffer(db, "seller", String(offer.id));
  assert.equal(read("userOffers/buyer/b1/status"), "cancelled");
  assert.equal(read("negotiations/b1/status"), "cancelled");
});

test("modo de pagamento: produção sem chave nunca simula por acidente", () => {
  assert.equal(paymentMode({ NODE_ENV: "production" }), "disabled");
  assert.equal(paymentMode({ NODE_ENV: "production", PAYMENTS_MOCK: "true" }), "mock");
  assert.equal(paymentMode({ NODE_ENV: "development" }), "mock");
  assert.equal(paymentMode({ NODE_ENV: "production", PAYMENTS_MOCK: "true", STRIPE_SECRET_KEY: "x" }), "stripe");
  assert.deepEqual(enabledMethods(null).map((m) => m.id), ["pix", "credit_card"]);
  assert.deepEqual(enabledMethods([{ id: "boleto" }, { id: "dinheiro" }]).map((m) => m.id), ["boleto"]);
});
