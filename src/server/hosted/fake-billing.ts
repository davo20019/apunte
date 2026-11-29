import type { Billing, BillingEvent, Checkout } from "./billing.js";

export interface FakeCheckout extends Checkout {
  url: string;
  successUrl: string; // with the checkout id filled in
  cancelUrl: string;
}

// In memory. For tests and local end-to-end runs only: it takes no money.
export class FakeBilling implements Billing {
  checkouts = new Map<string, FakeCheckout>();
  // What parseWebhook returns for the signature "good"; any other signature gives null.
  nextEvent: BillingEvent | null = null;
  cancelled: string[] = [];
  private counter = 0;

  // checkoutUrl: where a local run sends the browser to "pay".
  constructor(
    private readonly checkoutUrl: (id: string) => string = (id) =>
      `https://billing.test/checkout/${id}`,
  ) {}

  async createCheckout(a: {
    email?: string;
    customerId?: string;
    userId?: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ id: string; url: string }> {
    this.counter += 1;
    const id = `cs_fake_${this.counter}`;
    const url = this.checkoutUrl(id);
    this.checkouts.set(id, {
      paid: false,
      email: a.email ?? "",
      customerId: a.customerId ?? "",
      subscriptionId: "",
      paidUntil: 0,
      userId: a.userId ?? null,
      url,
      successUrl: a.successUrl.replaceAll("{CHECKOUT_ID}", id),
      cancelUrl: a.cancelUrl,
    });
    return { id, url };
  }

  // Marks the checkout paid, as the provider would once the card went through.
  pay(
    checkoutId: string,
    a: { customerId: string; subscriptionId: string; paidUntil: number },
  ): void {
    const checkout = this.checkouts.get(checkoutId);
    if (!checkout) throw new Error(`No such checkout: ${checkoutId}`);
    checkout.paid = true;
    checkout.customerId = a.customerId;
    checkout.subscriptionId = a.subscriptionId;
    checkout.paidUntil = a.paidUntil;
  }

  async getCheckout(id: string): Promise<Checkout | null> {
    const checkout = this.checkouts.get(id);
    if (!checkout) return null;
    const { paid, email, customerId, subscriptionId, paidUntil, userId } = checkout;
    return { paid, email, customerId, subscriptionId, paidUntil, userId };
  }

  async portalUrl(customerId: string, returnUrl: string): Promise<string> {
    return `https://billing.test/portal/${customerId}?return=${encodeURIComponent(returnUrl)}`;
  }

  async cancelNow(subscriptionId: string): Promise<void> {
    this.cancelled.push(subscriptionId);
  }

  async parseWebhook(_rawBody: string, signature: string | null): Promise<BillingEvent | null> {
    return signature === "good" ? this.nextEvent : null;
  }
}
