import { createHash } from "node:crypto";
import { realtimeDatabase } from "@/lib/firebase-admin";

export async function allowPublicShipping(request: Request): Promise<boolean> {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const ip = forwarded || request.headers.get("x-real-ip") || "unknown";
  const key = createHash("sha256").update(ip).digest("hex");
  const bucket = Math.floor(Date.now() / 60000);
  const configured = Number(process.env.SHIPPING_PUBLIC_RATE_LIMIT_PER_MINUTE ?? 20);
  const limit = Number.isFinite(configured) ? Math.min(Math.max(configured, 1), 100) : 20;
  const result = await realtimeDatabase.ref(`shippingRateLimit/${key}/${bucket}`).transaction(
    (value: number | null) => {
      const count = Number(value ?? 0);
      return count >= limit ? undefined : count + 1;
    },
    undefined,
    false,
  );
  if (Math.random() < 0.02) {
    void realtimeDatabase.ref(`shippingRateLimit/${key}/${bucket - 2}`).remove().catch(() => undefined);
  }
  return result.committed;
}

export async function allowProviderShipping(): Promise<boolean> {
  const bucket = Math.floor(Date.now() / 60000);
  const configured = Number(process.env.MELHORENVIO_PROVIDER_BUDGET_PER_MINUTE ?? 180);
  const limit = Number.isFinite(configured) ? Math.min(Math.max(configured, 1), 200) : 180;
  const result = await realtimeDatabase.ref(`shippingProviderBudget/${bucket}`).transaction(
    (value: number | null) => {
      const count = Number(value ?? 0);
      return count >= limit ? undefined : count + 1;
    },
    undefined,
    false,
  );
  if (Math.random() < 0.02) {
    void realtimeDatabase.ref(`shippingProviderBudget/${bucket - 2}`).remove().catch(() => undefined);
  }
  return result.committed;
}
