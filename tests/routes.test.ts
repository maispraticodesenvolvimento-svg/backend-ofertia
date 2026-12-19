import assert from "node:assert/strict";
import { Module } from "node:module";
import test from "node:test";
import Stripe from "stripe";
import { OrderError } from "../src/lib/order-service";
import { fakeDatabase } from "./fake-db";

// Troca banco, login e transportadora por versões de teste antes de carregar as rotas.
let fake = fakeDatabase();
const sessionOf = async (request: Request) => {
  const uid = request.headers.get("x-user");
  if (!uid) throw new OrderError("Sessão expirada.", 401);
  return { uid, email: `${uid}@example.com` };
};
const option = { id: "1", name: "PAC", company: "Correios", price: 20, deliveryTime: 5 };
const stubs: Record<string, unknown> = {
  "firebase-admin": { realtimeDatabase: { ref: (path?: string) => fake.db.ref(path) } },
  "require-user": {
    requireUser: sessionOf,
    requireAdmin: async (request: Request) => {
      const user = await sessionOf(request);
      if (user.uid !== "admin") throw new OrderError("Acesso restrito.", 403);
      return user;
    },
  },
  "melhor-envio": {
    FreightError: class extends Error {},
    quoteOfferFreight: async () => ({ options: [option], fromPostalCode: "1", toPostalCode: "2" }),
  },
};
const loader = Module as unknown as { _load: (id: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = function (this: unknown, id: string, ...rest: unknown[]) {
  const name = /(?:@|src)[\\/]lib[\\/]([\w-]+)(?:\.ts)?$/.exec(id)?.[1];
  return name && name in stubs ? stubs[name] : load.call(this, id, ...rest);
};

type Handler = (request: Request, context: any) => Promise<Response>;
const route = (path: string) => require(`../src/app/api/${path}/route`) as Record<string, Handler>;

async function call(path: string, method: string, user: string | null, options: { body?: unknown; id?: string; query?: string; raw?: string; headers?: Record<string, string> } = {}) {
  const request = new Request(`https://api.test/${options.query ?? ""}`, {
    method,
    headers: { ...(user ? { "x-user": user } : {}), ...options.headers },
    body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
  });
  const response = await route(path)[method](request, { params: Promise.resolve({ id: options.id }) });
  return { status: response.status, data: await response.json() as any };
}

const profile = (name: string) => ({ name, phone: "1", document: "123", address: { street: "Rua A", number: "1", city: "BH", state: "MG", cep: "30000000" } });

test.beforeEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.PAYMENTS_MOCK;
  fake = fakeDatabase({
    products: { p1: { name: "Celular", status: "active", stock: 5, price: 120 } },
    users: { seller: profile("Sara"), buyer: profile("Bia"), novo: { name: "Sem endereço" }, admin: { role: "admin" } },
    settings: { payments: { feePercent: 10, payoutDays: 0 } },
  });
});

const publish = async (user: string, body: object) =>
  (await call("products/[id]/offers", "POST", user, { id: "p1", body: { price: 100, ...body } })).data.item.id as string;
const buy = (user: string, offerId: string, extra: object = {}) => call("orders", "POST", user, {
  body: { productId: "p1", offerId, shippingServiceId: "1", acceptedShippingPrice: 20, paymentMethod: "pix", ...extra },
});

test("compra completa: anúncio, pedido, pagamento simulado, envio, entrega e saque", async () => {
  const offerId = await publish("seller", { type: "sell" });
  const created = await buy("buyer", offerId);
  assert.equal(created.status, 201);
  const id = created.data.item.id;
  assert.equal(created.data.item.deliveryAddress.name, "Bia");

  assert.deepEqual((await call("orders/[id]/payment", "POST", "buyer", { id })).data, { mode: "mock", url: null });
  assert.equal((await call("orders/[id]/payment", "POST", "seller", { id, body: { simulate: "approved" } })).status, 403);
  assert.equal((await call("orders/[id]/payment", "POST", "buyer", { id, body: { simulate: "declined" } })).status, 200);
  assert.equal((await call("orders/[id]", "GET", "buyer", { id })).data.item.payment.status, "declined");
  assert.equal((await call("orders/[id]/payment", "POST", "buyer", { id, body: { simulate: "approved" } })).status, 200);

  const sales = await call("orders", "GET", "seller", { query: "?sales=true" });
  assert.equal(sales.data.items[0].status, "paid");
  assert.equal(sales.data.items[0].customerEmail, undefined);
  assert.equal((await call("orders/[id]", "PATCH", "seller", { id, body: { action: "ship", trackingCode: "BR1" } })).data.item.status, "shipped");
  assert.equal((await call("orders/[id]", "PATCH", "buyer", { id, body: { action: "deliver" } })).data.item.status, "delivered");

  const pix = { amount: 90, pixKey: "k", pixType: "CPF" };
  assert.equal((await call("user/finance", "POST", "seller", { body: { ...pix, amount: 91 } })).status, 409);
  const withdrawal = (await call("user/finance", "POST", "seller", { body: pix })).data.item;
  assert.equal((await call("admin/withdrawals", "GET", "seller")).status, 403);
  const review = { userId: "seller", id: withdrawal.id, status: "approved" };
  assert.equal((await call("admin/withdrawals", "PATCH", "admin", { body: review })).status, 200);
  assert.equal((await call("admin/withdrawals", "PATCH", "admin", { body: review })).status, 409);
});

test("pedido recusa cadastro incompleto, frete alterado e forma desligada; estranhos não o veem", async () => {
  const offerId = await publish("seller", { type: "sell" });
  assert.equal((await buy("novo", offerId)).data.code, "PROFILE_INCOMPLETE");
  assert.equal((await buy("buyer", offerId, { acceptedShippingPrice: 5 })).data.code, "SHIPPING_PRICE_CHANGED");
  assert.equal((await buy("buyer", offerId, { paymentMethod: "boleto" })).status, 400);
  const { id } = (await buy("buyer", offerId)).data.item;
  assert.equal((await call("orders/[id]", "GET", "novo", { id })).status, 404);
  assert.equal((await call("orders/[id]", "GET", null, { id })).status, 401);
  assert.equal((await call("orders/[id]", "PATCH", "buyer", { id, body: { action: "cancel", asAdmin: true } })).status, 403);
  assert.equal((await call("orders/[id]", "PATCH", "buyer", { id, body: { action: "cancel" } })).data.item.status, "cancelled");
});

test("oferta de compra gera negociação, pode ser aceita e só o comprador vê a venda", async () => {
  const offerId = await publish("buyer", { type: "buy", price: 80 });
  assert.equal(fake.read(`negotiations/${offerId}/status`), "open");
  const accepted = await call("products/[id]/offers/accept", "POST", "seller", { id: "p1", body: { offerId } });
  assert.equal(accepted.status, 201);
  const visible = async (user: string | null) => (await call("products/[id]/offers", "GET", user, { id: "p1" })).data.sellOffers.length;
  assert.deepEqual([await visible(null), await visible("admin"), await visible("buyer")], [0, 0, 1]);
  assert.equal((await call("offers", "GET", null)).data.items.length, 0);
  assert.equal((await call("products/[id]/offers", "PATCH", "seller", { id: "p1", body: { offerId: accepted.data.item.id, price: 999 } })).status, 409);
});

test("editar e remover ofertas só funciona para o dono", async () => {
  const offerId = await publish("seller", { type: "sell" });
  const body = { offerId, price: 70 };
  assert.equal((await call("products/[id]/offers", "PATCH", "buyer", { id: "p1", body })).status, 403);
  assert.equal((await call("products/[id]/offers", "PATCH", "seller", { id: "p1", body })).data.item.price, 70);
  const query = `?offerId=${offerId}&productId=p1`;
  assert.equal((await call("user/offers", "DELETE", "buyer", { query })).status, 404);
  assert.equal((await call("user/offers", "DELETE", "seller", { query })).status, 200);
  assert.equal(fake.read("productOffers"), null);
});

test("favoritos são salvos por usuário", async () => {
  assert.equal((await call("user/favorites", "PUT", "buyer", { body: { productId: "p1" } })).status, 200);
  assert.equal((await call("user/favorites", "PUT", "buyer", { body: { productId: "x" } })).status, 404);
  assert.deepEqual((await call("user/favorites", "GET", "buyer", { query: "?ids=true" })).data.ids, ["p1"]);
  assert.equal((await call("user/favorites", "GET", "buyer")).data.items[0].name, "Celular");
  assert.deepEqual((await call("user/favorites", "GET", "seller", { query: "?ids=true" })).data.ids, []);
  await call("user/favorites", "DELETE", "buyer", { body: { productId: "p1" } });
  assert.equal(fake.read("userFavorites"), null);
});

test("webhook só aceita avisos assinados pela Stripe e aprova o pedido", async () => {
  const { id } = (await buy("buyer", await publish("seller", { type: "sell" }))).data.item;
  process.env.STRIPE_SECRET_KEY = "sk_test_falsa";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_falso";
  const raw = JSON.stringify({
    id: "evt_1", object: "event", type: "checkout.session.completed",
    data: { object: { id: "cs_1", status: "complete", payment_status: "paid", amount_total: 12000, currency: "brl", payment_intent: "pi_1", metadata: { orderId: id } } },
  });
  const forged = await call("payments/webhook", "POST", null, { raw, headers: { "stripe-signature": "t=1,v1=abc" } });
  assert.equal(forged.status, 400);
  assert.equal(fake.read(`orders/${id}/status`), "pending");
  // Com a Stripe ligada, ninguém aprova o próprio pedido pela simulação.
  assert.equal((await call("orders/[id]/payment", "POST", "buyer", { id, body: { simulate: "approved" } })).status, 403);
  const signature = new Stripe("sk_test_falsa").webhooks.generateTestHeaderString({ payload: raw, secret: "whsec_falso" });
  const signed = { raw, headers: { "stripe-signature": signature } };
  assert.equal((await call("payments/webhook", "POST", null, signed)).status, 200);
  assert.equal((await call("payments/webhook", "POST", null, signed)).status, 200);
  assert.equal(fake.read(`orders/${id}/status`), "paid");
});

test("rotina diária exige a senha e respeita o aviso desligado", async () => {
  process.env.CRON_SECRET = "segredo";
  assert.equal((await call("cron/daily", "GET", null)).status, 401);
  const headers = { authorization: "Bearer segredo" };
  assert.equal((await call("cron/daily", "GET", null, { headers })).status, 200);
  assert.equal(Object.keys(fake.read("users/admin/notifications")).length, 1);
  fake.write("settings/notifications/dailySummary", false);
  await call("cron/daily", "GET", null, { headers });
  assert.equal(Object.keys(fake.read("users/admin/notifications")).length, 1);
});

test("notificações devolvem a foto do produto, inclusive as antigas", async () => {
  fake.write("products/p1/imageIds", ["m1"]);
  fake.write("media/products/m1/dataUrl", "data:image/png;base64,AA==");
  fake.write("orders/o1", { items: [{ productId: "p1" }] });
  fake.write("users/buyer/notifications", {
    nova: { title: "Negociação aceita", link: "/admin/negotiations", productId: "p1" },
    produto: { title: "Antiga", link: "/buyer/product/p1" },
    pedido: { title: "Antiga", link: "/buyer/order/o1" },
    geral: { title: "Saque aprovado", link: "/buyer/hub?tab=4" },
  });
  const { data } = await call("notifications", "GET", "buyer", { query: "?images=true" });
  assert.deepEqual(data, {
    products: { nova: "p1", produto: "p1", pedido: "p1" },
    images: { p1: "data:image/png;base64,AA==" },
  });
  assert.equal((await call("notifications", "GET", "buyer")).data.items.length, 4);
  assert.equal((await call("notifications", "GET", null, { query: "?images=true" })).status, 401);
});

const notices = (uid: string) =>
  Object.values(fake.read(`users/${uid}/notifications`) ?? {}) as { title: string; link: string; productId?: string }[];
const titled = (uid: string, title: string) => notices(uid).filter((item) => item.title === title);

/** Pedido pago, já com os usuários comprador e vendedor. */
async function paidOrder() {
  const offerId = await publish("seller", { type: "sell" });
  const id = (await buy("buyer", offerId)).data.item.id as string;
  assert.equal((await call("orders/[id]/payment", "POST", "buyer", { id, body: { simulate: "approved" } })).status, 200);
  return id;
}

test("conversa do pedido: só as partes e o admin, sem repetir notificações", async () => {
  const id = await paidOrder();
  const say = (user: string | null, text: unknown, extra: object = {}) =>
    call("orders/[id]/messages", "POST", user, { id, body: { text, ...extra } });
  const list = (user: string, query = "") => call("orders/[id]/messages", "GET", user, { id, query });

  assert.equal((await say("buyer", "  Olá!  ")).status, 201);
  assert.equal((await say("buyer", "Quando envia?")).status, 201);
  assert.equal(titled("seller", "Nova mensagem").length, 1);
  assert.equal(titled("seller", "Nova mensagem")[0].link, `/buyer/order/${id}?chat=1`);
  assert.equal(titled("seller", "Nova mensagem")[0].productId, "p1");

  const { data } = await list("seller");
  assert.equal(data.role, "seller");
  assert.deepEqual(data.items.map((m: any) => [m.from, m.text]), [["buyer", "Olá!"], ["buyer", "Quando envia?"]]);
  assert.equal("uid" in data.items[0], false);

  // Com a conversa aberta não notifica; depois de sair, sim.
  await say("buyer", "Está aí?");
  assert.equal(titled("seller", "Nova mensagem").length, 1);
  fake.write(`orderChats/${id}/seen/seller`, 1);
  await say("buyer", "Oi?");
  assert.equal(titled("seller", "Nova mensagem").length, 2);

  assert.equal((await say("novo", "intruso")).status, 404);
  assert.equal((await say(null, "x")).status, 401);
  assert.equal((await say("buyer", "x", { asAdmin: true })).status, 404);
  assert.equal((await list("novo")).status, 404);
  assert.equal((await say("buyer", "   ")).status, 400);
  assert.equal((await say("buyer", "a".repeat(1001))).status, 400);
  assert.equal((await say("admin", "Posso ajudar?")).data.item.from, "admin");
});

test("reclamação entra na conversa, avisa todos e o vendedor não a encerra", async () => {
  const offerId = await publish("seller", { type: "sell" });
  const pending = (await buy("buyer", offerId)).data.item.id;
  const complaint = { reason: "Produto com defeito", description: "A tela chegou quebrada." };
  const open = (user: string, id: string, body: object = complaint) => call("orders/[id]/dispute", "POST", user, { id, body });
  assert.equal((await open("buyer", pending)).status, 409);

  const id = await paidOrder();
  assert.equal((await open("seller", id)).status, 403);
  assert.equal((await open("buyer", id, { ...complaint, reason: "Inventado" })).status, 400);
  assert.equal((await open("buyer", id, { ...complaint, description: "ruim" })).status, 400);
  assert.equal((await open("buyer", id)).status, 201);
  assert.equal((await open("buyer", id)).status, 409);
  assert.equal(titled("seller", "Reclamação aberta").length, 1);
  assert.equal(titled("admin", "Nova reclamação")[0].link, `/admin/orders/${id}`);

  const chat = (await call("orders/[id]/messages", "GET", "seller", { id })).data;
  assert.equal(chat.dispute.status, "open");
  assert.equal(chat.items[0].kind, "dispute");
  assert.match(chat.items[0].text, /tela chegou quebrada/);

  const close = (user: string) => call("orders/[id]/dispute", "PATCH", user, { id, body: {} });
  assert.equal((await close("seller")).status, 403);
  assert.equal((await close("buyer")).status, 200);
  assert.equal((await close("buyer")).status, 409);
  assert.equal(titled("seller", "Reclamação encerrada").length, 1);
  assert.equal(fake.read(`orders/${id}/dispute/status`), "resolved");
});

test("reclamação aberta bloqueia o valor da venda e o saque já pedido", async () => {
  const id = await paidOrder();
  const dispute = (method: string) => call("orders/[id]/dispute", method, "buyer", {
    id, body: { reason: "Produto com defeito", description: "A tela chegou quebrada." },
  });
  const finance = async () => (await call("user/finance", "GET", "seller")).data.finance;
  const withdraw = (amount: number) => call("user/finance", "POST", "seller", { body: { amount, pixKey: "k", pixType: "CPF" } });
  const listed = async () => (await call("admin/withdrawals", "GET", "admin")).data.items[0];

  const withdrawal = (await withdraw(50)).data.item;
  assert.equal((await listed()).blocked, false);
  await dispute("POST");
  const held = await finance();
  assert.deepEqual([held.availableBalance, held.blockedBalance, held.pendingBalance], [0, 90, 0]);
  assert.equal((await withdraw(10)).status, 409);
  assert.equal((await listed()).blocked, true);
  const review = (status: string) =>
    call("admin/withdrawals", "PATCH", "admin", { body: { userId: "seller", id: withdrawal.id, status } });
  assert.equal((await review("approved")).status, 409);

  // Outra venda sem reclamação continua disponível.
  await paidOrder();
  assert.equal((await finance()).availableBalance, 40);
  assert.equal((await listed()).blocked, false);

  await dispute("PATCH");
  const free = await finance();
  assert.deepEqual([free.availableBalance, free.blockedBalance], [130, 0]);
  assert.equal((await review("approved")).status, 200);
});

test("depois de recebido, os dois se avaliam e a nota aparece nas ofertas com as vendas", async () => {
  const id = await paidOrder();
  const rate = (user: string, stars: unknown, comment = "") =>
    call("orders/[id]/rating", "POST", user, { id, body: { stars, comment } });
  assert.equal((await rate("buyer", 5)).status, 409);
  await call("orders/[id]", "PATCH", "seller", { id, body: { action: "ship" } });
  await call("orders/[id]", "PATCH", "buyer", { id, body: { action: "deliver" } });
  assert.equal(titled("buyer", "Pedido recebido: avalie o vendedor").length, 1);
  assert.equal(titled("seller", "Pedido entregue: avalie o comprador").length, 1);

  for (const invalid of [6, -1, 2.5, "5", null]) assert.equal((await rate("buyer", invalid)).status, 400);
  assert.equal((await rate("novo", 5)).status, 404);
  assert.equal((await rate("admin", 5)).status, 403);
  const results = await Promise.all([rate("buyer", 4, " Rápido "), rate("buyer", 4)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal((await rate("seller", 0)).status, 201);

  const reputation = (await call("users/[id]/reputation", "GET", null, { id: "seller" })).data;
  assert.deepEqual([reputation.seller.average, reputation.seller.count, reputation.seller.sales], [4, 1, 1]);
  assert.equal(reputation.buyer.average, null);
  assert.equal("from" in reputation.seller.recent[0], false);
  const buyer = (await call("users/[id]/reputation", "GET", null, { id: "buyer" })).data.buyer;
  assert.deepEqual([buyer.average, buyer.count], [0, 1]);

  const order = (await call("orders/[id]", "GET", "seller", { id })).data;
  assert.equal(order.myRating.stars, 0);
  assert.equal(order.counterpart.role, "buyer");

  await publish("seller", { type: "sell" });
  await publish("buyer", { type: "buy", price: 50 });
  const offers = (await call("products/[id]/offers", "GET", null, { id: "p1" })).data;
  assert.deepEqual(offers.sellOffers[0].userReputation, { average: 4, count: 1, sales: 1 });
  assert.deepEqual(offers.buyOffers[0].userReputation, { average: 0, count: 1 });
  assert.equal((await call("offers", "GET", null, { query: "?type=sell" })).data.items[0].userReputation.sales, 1);
});
