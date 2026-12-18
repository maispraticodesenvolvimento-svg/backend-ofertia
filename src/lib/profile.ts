import { asRecord } from "@/lib/api-response";

export function isProfileComplete(profile: Record<string, unknown> | null): boolean {
  if (!profile) return false;
  const filled = (source: Record<string, unknown>, keys: string[]) =>
    keys.every((key) => String(source[key] ?? "").trim());
  const address = asRecord(profile.address);
  return filled(profile, ["name", "phone", "document"]) &&
    address !== null && filled(address, ["street", "number", "city", "state", "cep"]);
}
