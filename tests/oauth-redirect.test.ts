import assert from "node:assert/strict";
import test from "node:test";
import { oauthRedirect } from "../src/lib/oauth-redirect";

test("redirects to Melhor Envio and stores the state cookie", () => {
  const response = oauthRedirect("https://melhorenvio.com.br/oauth/authorize?state=abc", "abc", true);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://melhorenvio.com.br/oauth/authorize?state=abc");
  const cookie = response.headers.get("set-cookie") ?? "";
  assert.match(cookie, /^melhorenvio_oauth_state=abc;/);
  assert.match(cookie, /; Secure$/);
});

test("omits Secure on local http", () => {
  const cookie = oauthRedirect("https://melhorenvio.com.br/", "abc", false).headers.get("set-cookie") ?? "";
  assert.doesNotMatch(cookie, /Secure/);
});
