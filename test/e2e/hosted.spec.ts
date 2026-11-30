import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";

// A browser of its own with a CDP virtual WebAuthn authenticator, so each person
// holds only their own passkey and discoverable sign-in picks the right account.
async function person(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { context, page };
}

async function writeNote(page: Page, body: string) {
  await page.getByRole("button", { name: "New note" }).click();
  const editor = page.getByLabel("Note content");
  await expect(editor).toBeVisible();
  await editor.fill(body);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: "Back to list" }).click();
}

async function signOut(page: Page) {
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in with passkey" })).toBeVisible();
}

function row(page: Page, title: string) {
  return page.locator(".note-row-title", { hasText: title });
}

test("hosted: owner setup, paid sign-up, and two accounts that never see each other", async ({
  browser,
}) => {
  const owner = await person(browser);
  const buyer = await person(browser);

  // 1. The owner sets up with the setup code and an email, writes a note, signs out.
  await owner.page.goto("/setup?code=test-setup");
  await expect(owner.page.getByLabel("Setup code")).toHaveValue("test-setup");
  await owner.page.getByLabel("Your email").fill("owner@example.com");
  await owner.page.getByRole("button", { name: "Create passkey" }).click();
  await expect(owner.page.getByText("No notes yet.")).toBeVisible();
  await writeNote(owner.page, "# Owner secret\nprivate");
  await expect(row(owner.page, "Owner secret")).toBeVisible();
  await signOut(owner.page);

  // 2. A visitor buys an account: email, pay on the fake checkout, create a passkey.
  await buyer.page.goto("/login");
  await expect(buyer.page.getByRole("button", { name: "Sign in with passkey" })).toBeVisible();
  await expect(buyer.page.getByRole("link", { name: "Lost your passkey?" })).toBeVisible();
  await buyer.page.getByRole("button", { name: "Get Apunte — $12 a year" }).click();
  await expect(buyer.page).toHaveURL(/\/join$/);
  await buyer.page.getByLabel("Your email").fill("buyer@example.com");
  await buyer.page.getByRole("button", { name: "Continue" }).click();

  await expect(buyer.page).toHaveURL(/\/api\/hosted\/fake-checkout\//);
  await expect(buyer.page.getByText("buyer@example.com: $12 a year")).toBeVisible();
  await buyer.page.getByRole("button", { name: "Pay" }).click();

  await expect(buyer.page).toHaveURL(/\/welcome/);
  await expect(buyer.page.getByText("buyer@example.com")).toBeVisible();
  await buyer.page.getByRole("button", { name: "Create your passkey" }).click();

  // A new account starts empty: nothing of the owner's is in it.
  await expect(buyer.page.getByText("No notes yet.")).toBeVisible();
  await expect(row(buyer.page, "Owner secret")).toHaveCount(0);

  await writeNote(buyer.page, "# Buyer note\nhello");
  await expect(row(buyer.page, "Buyer note")).toBeVisible();
  await signOut(buyer.page);

  await buyer.page.getByRole("button", { name: "Sign in with passkey" }).click();
  await expect(row(buyer.page, "Buyer note")).toBeVisible();
  await expect(row(buyer.page, "Owner secret")).toHaveCount(0);
  await buyer.page.getByLabel("Search notes").fill("private");
  await expect(buyer.page.getByText("No notes match “private”")).toBeVisible();

  // 3. The owner signs back in and sees only their own note.
  await owner.page.getByRole("button", { name: "Sign in with passkey" }).click();
  await expect(row(owner.page, "Owner secret")).toBeVisible();
  await expect(row(owner.page, "Buyer note")).toHaveCount(0);
  await owner.page.getByLabel("Search notes").fill("hello");
  await expect(owner.page.getByText("No notes match “hello”")).toBeVisible();

  // 4. The same email cannot buy a second account.
  const visitor = await browser.newContext();
  const page = await visitor.newPage();
  await page.goto("/join");
  await page.getByLabel("Your email").fill("buyer@example.com");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("You already have an account.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in." })).toBeVisible();
  await expect(page).toHaveURL(/\/join$/);

  // 5. Asking for an emailed sign-in link. The fake mailer can't be read from
  // here, so this stops at the answer, and a bad link shows the expired screen.
  await page.goto("/login");
  await page.getByRole("link", { name: "Email me a sign-in link" }).click();
  await page.getByLabel("Your email").fill("buyer@example.com");
  await page.getByRole("button", { name: "Send link" }).click();
  await expect(page.getByText("If that email has an account, we sent a link.")).toBeVisible();
  await page.goto("/signin?token=not-a-real-token");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("This link has expired or was already used.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Email me a new link" })).toBeVisible();

  await Promise.all([owner.context.close(), buyer.context.close(), visitor.close()]);
});
