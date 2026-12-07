import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanPostalCode,
  normalizeShippingOptions,
  shippingCacheKey,
  shippingChanged,
  shippingPriceConflict,
  shippingServiceConflict,
  validPostalCode,
} from "../src/lib/shipping-rules";

test("accepts only eight digit postal codes after formatting", () => {
  assert.equal(cleanPostalCode("01310-100"), "01310100");
  assert.equal(validPostalCode("01310-100"), true);
  assert.equal(validPostalCode("01310-10"), false);
});

test("normalizes provider options, preferring customized values", () => {
  const options = normalizeShippingOptions([
    { id: 2, name: "Expressa", company: { name: "B" }, price: 30, delivery_time: 3 },
    { id: 1, name: "Econômica", company: { name: "A" }, price: 20, custom_price: 15, delivery_time: 8, custom_delivery_time: 6 },
    { id: 3, error: "unavailable", price: 5 },
    { id: 4, price: "invalid" },
  ]);
  assert.deepEqual(options.map((option) => option.id), ["1", "2"]);
  assert.equal(options[0].price, 15);
  assert.equal(options[0].deliveryTime, 6);
  assert.equal(options[0].company, "A");
});

test("cache key changes when an input affecting shipping changes", () => {
  const base = {
    baseUrl: "https://sandbox.melhorenvio.com.br",
    account: "platform",
    from: "01310100",
    to: "20040002",
    productId: "product",
    width: 10,
    height: 20,
    length: 30,
    weight: 1,
    insuranceValue: 100,
    quantity: 1,
  };
  assert.equal(shippingCacheKey(base), shippingCacheKey({ ...base }));
  assert.notEqual(shippingCacheKey(base), shippingCacheKey({ ...base, from: "40010000" }));
  assert.notEqual(shippingCacheKey(base), shippingCacheKey({ ...base, insuranceValue: 150 }));
  assert.notEqual(shippingCacheKey(base), shippingCacheKey({ ...base, quantity: 2 }));
});

test("order requires explicit acceptance of current shipping price", () => {
  assert.equal(shippingChanged(undefined, 0), true);
  assert.equal(shippingChanged("", 0), true);
  assert.equal(shippingChanged(0, 0), false);
  assert.equal(shippingChanged(19.9, 19.9), false);
  assert.equal(shippingChanged(19.9, 20), true);
});

test("order conflict contains fresh options and honors free shipping", () => {
  const options = [{ id: "1", name: "PAC", company: "Correios", price: 21, deliveryTime: 5 }];
  const conflict = shippingPriceConflict(19, options[0], false, options);
  assert.equal(conflict?.code, "SHIPPING_PRICE_CHANGED");
  assert.equal(conflict?.shippingPrice, 21);
  assert.deepEqual(conflict?.options, options);
  assert.equal(shippingPriceConflict(0, options[0], true, options), null);
});

test("missing service returns fresh choices for checkout", () => {
  const options = [{ id: "2", name: "SEDEX", company: "Correios", price: 31, deliveryTime: 2 }];
  const conflict = shippingServiceConflict(options);
  assert.equal(conflict.code, "SHIPPING_SERVICE_UNAVAILABLE");
  assert.deepEqual(conflict.options, options);
});
