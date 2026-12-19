/** Response.redirect() devolve cabeçalhos imutáveis; o cookie precisa entrar na criação da resposta. */
export function oauthRedirect(location: string, state: string, secure: boolean): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Cache-Control": "no-store",
      "Set-Cookie": `melhorenvio_oauth_state=${state}; Path=/api/shipping/oauth; HttpOnly; SameSite=Lax; Max-Age=600${secure ? "; Secure" : ""}`,
    },
  });
}
