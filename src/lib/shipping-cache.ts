import { realtimeDatabase } from "@/lib/firebase-admin";
import type { ShippingOption } from "@/lib/shipping-rules";

const pending = new Map<string, Promise<ShippingOption[]>>();

async function pruneExpiredQuotes(): Promise<void> {
  const expired = await realtimeDatabase.ref("shippingQuoteCache")
    .orderByChild("expiresAt")
    .endAt(Date.now())
    .limitToFirst(20)
    .get();
  if (!expired.exists()) return;
  const updates: Record<string, null> = {};
  expired.forEach((item) => {
    if (Number(item.val()?.expiresAt) <= Date.now()) updates[item.key as string] = null;
  });
  if (Object.keys(updates).length) await realtimeDatabase.ref("shippingQuoteCache").update(updates);
}

export async function cachedShippingOptions(
  key: string,
  load: () => Promise<ShippingOption[]>,
  fresh = false,
): Promise<ShippingOption[]> {
  if (fresh) return load();
  const existing = pending.get(key);
  if (existing) return existing;
  const task = (async () => {
    const ref = realtimeDatabase.ref(`shippingQuoteCache/${key}`);
    const snap = await ref.get();
    const value = snap.val() as { expiresAt?: number; options?: ShippingOption[] } | null;
    if (value && Number(value.expiresAt) > Date.now() && Array.isArray(value.options)) {
      return value.options;
    }
    const options = await load();
    const configured = Number(process.env.MELHORENVIO_QUOTE_CACHE_TTL_SECONDS ?? 900);
    const seconds = Number.isFinite(configured) ? Math.min(Math.max(configured, 0), 3600) : 900;
    if (seconds > 0) {
      await ref.set({ options, expiresAt: Date.now() + seconds * 1000 });
      if (Math.random() < 0.02) void pruneExpiredQuotes().catch(() => undefined);
    }
    return options;
  })();
  pending.set(key, task);
  try {
    return await task;
  } finally {
    pending.delete(key);
  }
}
