import assert from "node:assert/strict";
import test from "node:test";
import { createPublicShippingHandler } from "../src/lib/public-shipping";

function request(body: unknown) {
  return new Request("https://example.test/api/shipping/product", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("public route rejects Firebase path injection before reading offers", async () => {
  let reads = 0;
  const handler = createPublicShippingHandler({
    allowRequest: async () => true,
    productIsActive: async () => true,
    readOffers: async () => { reads++; return {}; },
    quoteOffer: async () => ({ options: [] }),
  });
  for (const productId of ["a/b", "a.b", "a#b", "a$b", "a[b", "a]b"]){
    const response = await handler(request({ productId, destinationPostalCode: "01310-100" }));
    assert.equal(response.status, 400);
  }
  assert.equal(reads, 0);
});

test("public route returns only active sell offers and isolates failures", async () => {
  const handler = createPublicShippingHandler({
    allowRequest: async () => true,
    productIsActive: async () => true,
    readOffers: async () => ({
      one: { type: "sell", status: "active" },
      two: { type: "sell", status: "active" },
      three: { type: "buy", status: "active" },
      four: { type: "sell", status: "inactive" },
    }),
    quoteOffer: async (_product, offer) => {
      if (offer === "two") throw Object.assign(new Error("provider token"), { status: 502 });
      return { options: [{ id: "1", name: "PAC", company: "Correios", price: 12, deliveryTime: 5 }] };
    },
  });
  const response = await handler(request({ productId: "product", destinationPostalCode: "01310-100" }));
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(data.items.map((item: { offerId: string }) => item.offerId), ["one", "two"]);
  assert.equal(data.items[0].options[0].price, 12);
  assert.doesNotMatch(data.items[1].error, /provider token/);
});

test("public route paginates every active offer", async () => {
  const offers = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`offer${String(i).padStart(2, "0")}`, { type: "sell" }]));
  const handler = createPublicShippingHandler({
    allowRequest: async () => true,
    productIsActive: async () => true,
    readOffers: async () => offers,
    quoteOffer: async () => ({ options: [] }),
  });
  const first = await (await handler(request({ productId: "product", destinationPostalCode: "01310100" }))).json();
  const second = await (await handler(request({ productId: "product", destinationPostalCode: "01310100", offset: first.nextOffset }))).json();
  assert.equal(first.items.length, 10);
  assert.equal(second.items.length, 3);
  assert.equal(second.nextOffset, null);
});

test("public route applies request limit", async () => {
  const handler = createPublicShippingHandler({
    allowRequest: async () => false,
    productIsActive: async () => true,
    readOffers: async () => { throw new Error("must not read"); },
    quoteOffer: async () => ({ options: [] }),
  });
  assert.equal((await handler(request({ productId: "product", destinationPostalCode: "01310100" }))).status, 429);
});

test("inactive product does not expose its offer IDs", async () => {
  let reads = 0;
  const handler = createPublicShippingHandler({
    allowRequest: async () => true,
    productIsActive: async () => false,
    readOffers: async () => { reads++; return { secret: { type: "sell" } }; },
    quoteOffer: async () => ({ options: [] }),
  });
  const response = await handler(request({ productId: "inactive", destinationPostalCode: "01310100" }));
  assert.equal(response.status, 404);
  assert.equal(reads, 0);
  assert.doesNotMatch(await response.text(), /secret/);
});
