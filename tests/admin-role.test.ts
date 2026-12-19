import assert from "node:assert/strict";
import { Module } from "node:module";
import test from "node:test";
import { notifyAdmins } from "../src/lib/notifications";
import { fakeDatabase } from "./fake-db";

let fake = fakeDatabase();
const firebase = {
  realtimeDatabase: { ref: (path?: string) => fake.db.ref(path) },
  // O cookie de teste é "uid|email".
  firebaseAuth: {
    verifySessionCookie: async (cookie: string) => {
      const [uid, email] = cookie.split("|");
      return { uid, email };
    },
  },
};
const loader = Module as unknown as { _load: (id: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = function (this: unknown, id: string, ...rest: unknown[]) {
  return /lib[\\/]firebase-admin(?:\.ts)?$/.test(id) ? firebase : load.call(this, id, ...rest);
};
const { requireAdmin } = require("../src/lib/require-user") as typeof import("../src/lib/require-user");
const me = require("../src/app/api/auth/me/route") as typeof import("../src/app/api/auth/me/route");
const profile = require("../src/app/api/auth/profile/route") as typeof import("../src/app/api/auth/profile/route");

const as = (uid: string, email: string, init: RequestInit = {}) =>
  new Request("https://api.test/", { ...init, headers: { cookie: `ofertia_session=${uid}|${email}` } });

test.beforeEach(() => {
  delete process.env.ADMIN_EMAIL;
  fake = fakeDatabase({
    users: {
      dono: { email: "dono@x.com", role: "buyer", name: "Dono" },
      ana: { email: "ana@x.com", role: "admin" },
      bia: { email: "bia@x.com" },
    },
  });
});

test("sem a variável, só o papel do banco dá acesso de admin", async () => {
  assert.equal((await requireAdmin(as("ana", "ana@x.com"))).uid, "ana");
  await assert.rejects(requireAdmin(as("dono", "dono@x.com")), /FORBIDDEN/);
  await assert.rejects(requireAdmin(as("bia", "")), /FORBIDDEN/);
  // Nenhum e-mail fica fixo no código.
  await assert.rejects(requireAdmin(as("bia", "maispraticodesenvolvimento@gmail.com")), /FORBIDDEN/);
});

test("ADMIN_EMAIL é admin nas rotas sem alterar o papel salvo no banco", async () => {
  process.env.ADMIN_EMAIL = " Dono@X.com ";
  assert.equal((await requireAdmin(as("dono", "dono@x.com"))).uid, "dono");
  await assert.rejects(requireAdmin(as("bia", "bia@x.com")), /FORBIDDEN/);
  assert.equal((await (await me.GET(as("dono", "dono@x.com"))).json()).role, "admin");

  const body = JSON.stringify({ name: "Novo nome" });
  const saved = [
    await profile.GET(as("dono", "dono@x.com")),
    await profile.PUT(as("dono", "dono@x.com", { method: "PUT", body })),
    await profile.POST(as("dono", "dono@x.com", { method: "POST" })),
    await profile.POST(as("dono", "dono@x.com", { method: "POST", body })),
  ];
  for (const response of saved) assert.equal((await response.json()).item.role, "admin");
  assert.equal(fake.read("users/dono/role"), "buyer");
});

test("os avisos de admin chegam ao admin fixo e aos do banco", async () => {
  process.env.ADMIN_EMAIL = "dono@x.com";
  await notifyAdmins(fake.db, "newOrders", { title: "Novo pedido", body: "x", link: "/admin/orders" });
  const received = ["dono", "ana", "bia"].map((uid) => Object.keys(fake.read(`users/${uid}/notifications`) ?? {}).length);
  assert.deepEqual(received, [1, 1, 0]);
});
