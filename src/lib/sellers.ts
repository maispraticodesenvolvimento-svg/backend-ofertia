import type { Database } from "firebase-admin/database";

export async function sellerUids(db: Database): Promise<Set<string>> {
  const offers = (await db.ref("userOffers").get()).val() as Record<string, Record<string, { type?: string }>> | null;
  return new Set(Object.entries(offers ?? {})
    .filter(([, rows]) => Object.values(rows).some((offer) => offer.type === "sell"))
    .map(([uid]) => uid));
}
