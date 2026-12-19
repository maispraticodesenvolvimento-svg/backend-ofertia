import { randomBytes } from "node:crypto";
import { requireAdmin } from "@/lib/require-user";
import { apiError } from "@/lib/api-response";
import { melhorEnvioAuthorizationUrl } from "@/lib/melhor-envio-oauth";
import { oauthRedirect } from "@/lib/oauth-redirect";

export async function GET(request: Request) {
  try {
    await requireAdmin(request);
    const state = randomBytes(24).toString("hex");
    const secure = new URL(request.url).protocol === "https:";
    return oauthRedirect(melhorEnvioAuthorizationUrl(state), state, secure);
  } catch (error) {
    return apiError(error);
  }
}
