import { realtimeDatabase } from "@/lib/firebase-admin";
import { randomUUID } from "node:crypto";
import { melhorEnvioBaseUrl, melhorEnvioEnvironment } from "@/lib/melhor-envio-config";

type StoredTokens = { accessToken: string; refreshToken: string; expiresAt: number };
const refreshMarginMs = 5 * 60 * 1000;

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
  if (stored?.accessToken && stored.expiresAt > Date.now() + refreshMarginMs) return stored.accessToken;
  if (stored?.refreshToken) return refreshStoredToken(stored);
  return process.env.MELHORENVIO_API_TOKEN?.trim() ?? "";
}

async function refreshStoredToken(previous: StoredTokens): Promise<string> {
  const leaseRef = tokenRef().child("refreshLease");
  const owner = randomUUID();
  const lease = await leaseRef.transaction((current: { owner?: string; expiresAt?: number } | null) =>
    current?.expiresAt && current.expiresAt > Date.now()
      ? undefined
      : { owner, expiresAt: Date.now() + 30000 },
  undefined, false);
  if (!lease.committed) {
    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const updated = (await tokenRef().get()).val() as StoredTokens | null;
      if (updated?.accessToken && updated.expiresAt > Date.now() + refreshMarginMs) return updated.accessToken;
    }
    throw new Error("A renovação do token do Melhor Envio está em andamento. Tente novamente.");
  }
  try {
    const latest = (await tokenRef().get()).val() as StoredTokens | null;
    if (latest?.accessToken && latest.expiresAt > Date.now() + refreshMarginMs) return latest.accessToken;
    const { clientId, clientSecret, redirectUri } = melhorEnvioOAuthConfig();
    const response = await fetch(`${melhorEnvioBaseUrl()}/oauth/token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": process.env.MELHORENVIO_USER_AGENT || "Ofertia (maispraticodesenvolvimento@gmail.com)",
      },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: Number(clientId),
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        refresh_token: latest?.refreshToken ?? previous.refreshToken,
      }),
      signal: AbortSignal.timeout(15000),
      cache: "no-store",
    });
    const payload: unknown = await response.json().catch(() => null);
    const data = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
    if (!response.ok || typeof data?.access_token !== "string" || typeof data.refresh_token !== "string") {
      throw new Error("Não foi possível renovar o token do Melhor Envio. Reautorize a conta.");
    }
    const expiresIn = Number(data.expires_in);
    const tokens: StoredTokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 2592000) * 1000,
    };
    await tokenRef().update(tokens);
    return tokens.accessToken;
  } finally {
    const current = (await leaseRef.get()).val() as { owner?: string } | null;
    if (current?.owner === owner) await leaseRef.remove();
  }
}
