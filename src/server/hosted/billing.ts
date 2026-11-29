export interface Checkout {
  paid: boolean;
  email: string;
  customerId: string;
  subscriptionId: string;
  paidUntil: number; // unix ms
  userId: string | null; // set for a renewal by an existing account
}

export type BillingEvent =
  | {
      id: string;
      type: "paid";
      customerId: string;
      subscriptionId: string;
      email: string | null;
      paidUntil: number;
      userId: string | null;
    }
  | { id: string; type: "ended"; customerId: string } // subscription fully ended
  | { id: string; type: "reversed"; customerId: string } // refund or chargeback
  | { id: string; type: "ignored" };

export interface Billing {
  // "{CHECKOUT_ID}" in successUrl stands for the new checkout's id; the adapter maps it.
  createCheckout(a: {
    email?: string;
    customerId?: string;
    userId?: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ id: string; url: string }>;
  getCheckout(id: string): Promise<Checkout | null>;
  portalUrl(customerId: string, returnUrl: string): Promise<string>;
  cancelNow(subscriptionId: string): Promise<void>;
  // null = bad signature
  parseWebhook(rawBody: string, signature: string | null): Promise<BillingEvent | null>;
}
