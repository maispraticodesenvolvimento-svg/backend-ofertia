export function melhorEnvioSandbox(): boolean {
  return ["true", "1"].includes((process.env.MELHORENVIO_SANDBOX ?? "true").trim().toLowerCase());
}

export function melhorEnvioBaseUrl(): string {
  return melhorEnvioSandbox()
    ? "https://sandbox.melhorenvio.com.br"
    : "https://melhorenvio.com.br";
}

export function melhorEnvioEnvironment(): "sandbox" | "production" {
  return melhorEnvioSandbox() ? "sandbox" : "production";
}
