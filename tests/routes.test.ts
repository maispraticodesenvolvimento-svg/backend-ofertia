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
