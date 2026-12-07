import { createHash } from "node:crypto";

export type ShippingOption = {
  id: string;
  name: string;
  company: string;
  price: number;
  deliveryTime: number | null;
};

export function cleanPostalCode(value: unknown): string {
  return String(value ?? "").replace(/\D/g, "");
}

export function validPostalCode(value: unknown): boolean {
  return cleanPostalCode(value).length === 8;
}

export function normalizeShippingOptions(payload: unknown): ShippingOption[] {
  const data = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  const records = Array.isArray(payload) ? payload : Array.isArray(data?.items) ? data.items : [];
  return records.flatMap((entry): ShippingOption[] => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    if (record.error) return [];
    const id = String(record.id ?? "");
    const price = Number(record.custom_price ?? record.price);
    if (!id || !Number.isFinite(price) || price < 0) return [];
    const company = record.company && typeof record.company === "object"
      ? (record.company as Record<string, unknown>).name
      : record.company_name;
    const delivery = Number(record.custom_delivery_time ?? record.delivery_time);
    return [{
      id,
      name: String(record.name ?? record.service ?? "Serviço de entrega"),
      company: String(company ?? "Transportadora"),
      price,
      deliveryTime: Number.isFinite(delivery) && delivery >= 0 ? delivery : null,
    }];
  }).sort((a, b) => a.price - b.price);
}

export function shippingCacheKey(input: {
  baseUrl: string;
  account: string;
  from: string;
  to: string;
  productId: string;
  width: number;
  height: number;
  length: number;
  weight: number;
  insuranceValue: number;
  quantity: number;
}): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export function shippingChanged(acceptedPrice: unknown, currentPrice: number): boolean {
  if (acceptedPrice === null || acceptedPrice === undefined || acceptedPrice === "") return true;
  const price = Number(acceptedPrice);
  return !Number.isFinite(price) || Math.abs(price - currentPrice) > 0.009;
}
