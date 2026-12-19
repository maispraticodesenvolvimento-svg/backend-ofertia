const localFrontendOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const publishedOrigin = "https://ofertia-web-kappa.vercel.app";

const configuredOrigins = () => (process.env.FRONTEND_ORIGIN ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

export function allowedOrigin(origin: string | null): string | null {
  return origin && (origin === publishedOrigin || configuredOrigins().includes(origin) || localFrontendOrigin.test(origin))
    ? origin
    : null;
}

/** Para onde a Stripe devolve o comprador. Só aceita endereços conhecidos do site. */
export function returnOrigin(request: Request): string {
  return allowedOrigin(request.headers.get("origin")) ?? publishedOrigin;
}
