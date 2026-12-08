import { realtimeDatabase } from "@/lib/firebase-admin";
import { melhorEnvioBaseUrl, melhorEnvioEnvironment } from "@/lib/melhor-envio-config";

type StoredTokens = { accessToken: string; refreshToken: string; expiresAt: number };

function tokenRef() {
  return realtimeDatabase.ref(`integrations/melhorEnvio/${melhorEnvioEnvironment()}`);
}

export function melhorEnvioOAuthConfig() {
  const clientId = process.env.MELHORENVIO_CLIENT_ID?.trim();
  const clientSecret = process.env.MELHORENVIO_CLIENT_SECRET?.trim();
  const redirectUri = process.env.MELHORENVIO_REDIRECT_URI?.trim();
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("Configure Client ID, Secret e callback do Melhor Envio no servidor.");
  }
  return { clientId, clientSecret, redirectUri };
}

export function melhorEnvioAuthorizationUrl(state: string): string {
  const { clientId, redirectUri } = melhorEnvioOAuthConfig();
  const url = new URL(`${melhorEnvioBaseUrl()}/oauth/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "shipping-calculate");
  url.searchParams.set("state", state);
  return url.toString();
}

export async function exchangeMelhorEnvioCode(code: string): Promise<void> {
  const { clientId, clientSecret, redirectUri } = melhorEnvioOAuthConfig();
  const response = await fetch(`${melhorEnvioBaseUrl()}/oauth/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": process.env.MELHORENVIO_USER_AGENT || "Ofertia (maispraticodesenvolvimento@gmail.com)",
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: Number(clientId),
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code,
    }),
    signal: AbortSignal.timeout(15000),
    cache: "no-store",
  });
  const payload: unknown = await response.json().catch(() => null);
  const data = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  if (!response.ok || typeof data?.access_token !== "string" || typeof data.refresh_token !== "string") {
    throw new Error("Não foi possível obter o token do Melhor Envio.");
  }
  const expiresIn = Number(data.expires_in);
  const tokens: StoredTokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 2592000) * 1000,
  };
  await tokenRef().set(tokens);
}

export async function melhorEnvioAccessToken(): Promise<string> {
  const snap = await tokenRef().get();
  const stored = snap.val() as StoredTokens | null;
  if (stored?.accessToken && stored.expiresAt > Date.now()) return stored.accessToken;
  return process.env.MELHORENVIO_API_TOKEN?.trim() ?? "";
}
