/**
 * O papel de admin vem de users/{uid}/role no banco. ADMIN_EMAIL define um admin
 * fixo, que mantém o acesso mesmo se o banco for alterado.
 */
export function isFixedAdmin(email: unknown): boolean {
  const fixed = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  return Boolean(fixed) && typeof email === "string" && email.trim().toLowerCase() === fixed;
}

export function effectiveRole(role: unknown, email: unknown): string {
  if (isFixedAdmin(email)) return "admin";
  return typeof role === "string" && role ? role : "buyer";
}
