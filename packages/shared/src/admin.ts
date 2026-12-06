import { z } from "zod";

export type AdminSellerDto = {
  id: string;
  storeName: string;
  slug: string;
  ownerName: string;
  phone: string;
  instagramUrl: string | null;
  tiktokUrl: string | null;
  status: "pending" | "approved" | "suspended" | "banned";
  suspendedReason: string | null;
  createdAt: string;
  approvedAt: string | null;
  liveProducts: number;
  deliveryAreas: number;
  orders: number;
};

export const suspendSchema = z.object({
  reason: z.string().trim().min(3, "Say why, so there's a record.").max(300),
});

export type AdminSellerFilter = "pending" | "approved" | "suspended";

/** A paid order that can't be fulfilled and has no refund yet. */
export type AdminRefundCandidateDto = {
  orderCode: string;
  storeName: string;
  customerName: string;
  customerPhone: string;
  amountPesewas: number;
  why: string;
};

export type AdminRefundDto = {
  id: string;
  orderCode: string;
  storeName: string;
  customerName: string;
  customerPhone: string;
  amountPesewas: number;
  /** requested = saved but not confirmed sent; pending = with Paystack; processed = done; failed. */
  status: "requested" | "pending" | "processed" | "failed";
  reason: string;
  failureNote: string | null;
  createdAt: string;
};

export const refundRequestSchema = z.object({
  orderCode: z.string().trim().min(4).max(12),
  reason: z.string().trim().min(3, "Give a short reason.").max(300),
});
