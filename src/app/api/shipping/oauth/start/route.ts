import { randomBytes } from "node:crypto";
import { requireAdmin } from "@/lib/require-user";
import { apiError } from "@/lib/api-response";
import { melhorEnvioAuthorizationUrl } from "@/lib/melhor-envio-oauth";

export async function GET(request: Request) {
  try {
    await requireAdmin(request);
    const state = randomBytes(24).toString("hex");
    const secure = new URL(request.url).protocol === "https:";
    const response = Response.redirect(melhorEnvioAuthorizationUrl(state));
    response.headers.append("Set-Cookie", `melhorenvio_oauth_state=${state}; Path=/api/shipping/oauth; HttpOnly; SameSite=Lax; Max-Age=600${secure ? "; Secure" : ""}`);
    return response;
  } catch (error) {
    return apiError(error);
  }
}
