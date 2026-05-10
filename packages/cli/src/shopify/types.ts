// Shared types for Shopify Admin API interaction. Kept minimal —
// only fields we actually need for the customer-service agent.

export interface ShopifyProduct {
  id: number;
  title: string;
  handle: string;
  status: "active" | "archived" | "draft";
  variants: ShopifyVariant[];
}

export interface ShopifyVariant {
  id: number;
  title: string;
  sku: string | null;
  price: string;
  inventory_quantity: number;
  inventory_item_id: number;
}

export interface ShopifyOrder {
  id: number;
  /** Display name like "#1024" — what customers say on the phone. */
  name: string;
  email: string;
  created_at: string;
  financial_status:
    | "paid"
    | "pending"
    | "refunded"
    | "voided"
    | "partially_refunded"
    | "partially_paid"
    | null;
  fulfillment_status:
    | "fulfilled"
    | "partial"
    | "restocked"
    | "unfulfilled"
    | null;
  line_items: Array<{ title: string; quantity: number; price: string }>;
  total_price: string;
}

export interface InventoryAnswer {
  productTitle: string;
  inStock: boolean;
  totalQty: number;
  variantBreakdown?: Array<{ variantTitle: string; qty: number }>;
}

export interface OrderAnswer {
  orderName: string;
  status:
    | "processing" // paid but not yet shipped
    | "shipped"
    | "delivered"
    | "refunded"
    | "unpaid"
    | "unknown";
  shippedDaysAgo?: number;
  eligibleForReturn: boolean;
  returnPolicySummary: string;
}
