import { timingSafeEqual } from "node:crypto";
import { exchangeMelhorEnvioCode } from "@/lib/melhor-envio-oauth";

function matchingState(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  const cookie = request.headers.get("cookie") ?? "";
  const expected = cookie.split(";").map((part) => part.trim())
    .find((part) => part.startsWith("melhorenvio_oauth_state="))?.slice("melhorenvio_oauth_state=".length) ?? "";
  const headers = { "Set-Cookie": "melhorenvio_oauth_state=; Path=/api/shipping/oauth; HttpOnly; SameSite=Lax; Max-Age=0" };
  if (!code || !matchingState(expected, state)) {
    return new Response("Autorização inválida ou expirada. Inicie novamente.", { status: 400, headers });
  }
  try {
    await exchangeMelhorEnvioCode(code);
    return new Response("Melhor Envio conectado ao backend. Você pode fechar esta aba.", { headers });
  } catch {
    return new Response("Não foi possível concluir a autorização do Melhor Envio.", { status: 502, headers });
  }
}
