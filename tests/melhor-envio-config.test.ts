import assert from "node:assert/strict";
import test from "node:test";
import { melhorEnvioBaseUrl, melhorEnvioEnvironment } from "../src/lib/melhor-envio-config";

test("selects Melhor Envio sandbox with true or 1", () => {
  const old = process.env.MELHORENVIO_SANDBOX;
  try {
    for (const value of ["true", "1"]) {
      process.env.MELHORENVIO_SANDBOX = value;
      assert.equal(melhorEnvioBaseUrl(), "https://sandbox.melhorenvio.com.br");
      assert.equal(melhorEnvioEnvironment(), "sandbox");
    }
  } finally {
    if (old === undefined) delete process.env.MELHORENVIO_SANDBOX;
    else process.env.MELHORENVIO_SANDBOX = old;
  }
});

test("selects Melhor Envio production with false or 0", () => {
  const old = process.env.MELHORENVIO_SANDBOX;
  try {
    for (const value of ["false", "0"]) {
      process.env.MELHORENVIO_SANDBOX = value;
      assert.equal(melhorEnvioBaseUrl(), "https://melhorenvio.com.br");
      assert.equal(melhorEnvioEnvironment(), "production");
    }
  } finally {
    if (old === undefined) delete process.env.MELHORENVIO_SANDBOX;
    else process.env.MELHORENVIO_SANDBOX = old;
  }
});
