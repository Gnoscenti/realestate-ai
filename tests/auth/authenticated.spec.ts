import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { WORKSPACE_STORAGE_BASE_KEY } from "@/lib/auth/workspace-storage-keys";

async function signUp(page:Page) {
  await page.goto("/marketing");
  await expect(page).toHaveURL(/\/login/);
  await page.getByRole("button",{name:"Create account",exact:true}).click();
  await page.locator("#login-name").fill("Isolated Browser Agent");
  await page.locator("#login-email").fill("browser-"+randomUUID()+"@example.test");
  await page.locator("#login-password").fill("Test!"+randomUUID());
  const submit = page.getByRole("button", { name: "Create account with email" });
  let waitedMs = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const responsePromise = page.waitForResponse(response =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/auth/sign-up/email",
    );
    await submit.click();
    const response = await responsePromise;
    if (response.status() !== 429) {
      expect(response.ok(), `Email signup returned HTTP ${response.status()}`).toBe(true);
      await expect(page.locator("#access-code")).toBeVisible();
      return;
    }

    // Production Better Auth 1.6 uses a 3-request/10-second signup limit and
    // returns X-Retry-After in seconds. Tests share its real per-path bucket.
    // Honor that signal (or standard Retry-After) without weakening the gate.
    const headers = response.headers();
    const retryAfter = headers["retry-after"] ?? headers["x-retry-after"];
    const seconds = retryAfter?.trim() ? Number(retryAfter) : Number.NaN;
    const retryAt = Number.isFinite(seconds)
      ? Date.now() + seconds * 1_000
      : Date.parse(retryAfter ?? "");
    const waitMs = Math.max(0, retryAt - Date.now()) + 250;
    if (attempt === 2 || !Number.isFinite(waitMs) || waitedMs + waitMs > 30_000) {
      throw new Error(`Email signup remained rate-limited or returned an invalid/excessive retry delay: ${retryAfter ?? "missing"}`);
    }
    waitedMs += waitMs;
    await expect(submit).toBeEnabled();
    await page.waitForTimeout(waitMs);
  }
}
async function unlock(page:Page) {
  await page.locator("#access-code").fill("TEST-ACCESS-NOT-PRODUCTION");
  await page.getByRole("button",{name:"Redeem code",exact:true}).click();
  await expect(page.getByTestId("entitled-workspace")).toBeVisible();
}

test("confirmed onboarding follows its signed-in owner across browsers and stays out of another account", async ({ page, browser, request }) => {
  await signUp(page);
  await unlock(page);
  await page.goto("/");
  await expect(page.getByLabel("Your real-estate website", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Continue without a page", exact: true }).click();
  const name = `Owner ${randomUUID().slice(0, 8)}`;
  await page.locator("#agent-name").fill(name);
  await page.locator("#brokerage").fill("Owner's confirmed brokerage");
  await page.getByRole("button", { name: "Confirm profile and open workspace" }).click();
  await expect(page.getByRole("heading", { name: "Your business overview" })).toBeVisible();
  const device = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    await device.addCookies(await page.context().cookies());
    const restored = await device.newPage();
    await restored.goto("/");
    await expect(restored.getByRole("heading", { name: "Your business overview" })).toBeVisible();
    await expect(restored.getByTestId("fresh-workspace-guide")).toContainText(name);
    const stranger = await other.newPage();
    await signUp(stranger);
    await unlock(stranger);
    await stranger.goto("/");
    await expect(stranger.getByLabel("Your real-estate website", { exact: true })).toBeVisible();
    await expect(stranger.getByText(name, { exact: true })).toHaveCount(0);
    await expect(stranger.getByText("Owner's confirmed brokerage", { exact: true })).toHaveCount(0);

    // Exercise the deployed GET handler with real, independent Better Auth cookies.
    // The endpoint rejects foreign workspaces before checking the media identifier.
    const session = await page.request.get("/api/auth/get-session");
    expect(session.ok()).toBe(true);
    const { user } = await session.json();
    const ownCalls = `/api/voice/calls?${new URLSearchParams({ workspaceId: `personal:${user.id}` })}`;
    const playback = `${ownCalls}&recording=voice_call_${randomUUID()}`;
    const ownLog = await page.request.get(ownCalls);
    expect(ownLog.status()).toBe(200);
    expect((await ownLog.json()).calls).toEqual([]);
    const missingMedia = await page.request.get(playback);
    expect(missingMedia.status()).toBe(404);
    expect(await missingMedia.text()).toBe("");
    for (const url of [ownCalls, playback]) {
      const foreign = await stranger.request.get(url);
      expect(foreign.status()).toBe(404);
      expect(await foreign.json()).toEqual({ error: "Workspace not found" });
      const anonymous = await request.get(url);
      expect(anonymous.status()).toBe(401);
      expect(await anonymous.json()).toEqual({ error: "Unauthorized" });
    }
  } finally {
    await device.close();
    await other.close();
  }
});
test("real sessions enforce the paywall, persist social drafts and isolate another account",async({page,browser})=>{
  await signUp(page);
  await page.evaluate(base=>{
    const key=Object.keys(localStorage).find(k=>k.startsWith(base+":"));
    if(!key) throw new Error("Expected a user-scoped workspace key");
    const stored=JSON.parse(localStorage.getItem(key) || "{}");
    stored.state.billing={...stored.state.billing,status:"code",activatedAt:new Date().toISOString(),expiresAt:"2099-01-01T00:00:00.000Z"};
    localStorage.setItem(key,JSON.stringify(stored));
  },WORKSPACE_STORAGE_BASE_KEY);
  await page.route("**/_serverFn/**",route=>route.abort("failed"));
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("couldn't verify your access");
  await expect(page.getByTestId("entitled-workspace")).toHaveCount(0);
  await page.unroute("**/_serverFn/**");
  await page.getByRole("button",{name:"Retry access check"}).click();
  await expect(page.locator("#access-code")).toBeVisible();
  await expect(page.getByTestId("entitled-workspace")).toHaveCount(0);
  await page.locator("#access-code").fill("NOT-A-VALID-CODE");
  await page.getByRole("button",{name:"Redeem code",exact:true}).click();
  await expect(page.getByText(/Invalid code/).first()).toBeVisible();
  await unlock(page);
  await page.getByRole("link",{name:"Social Desk",exact:true}).click();
  const title="Private source note "+randomUUID();
  await page.locator("#social-facts").fill("Authorized synthetic test content about explaining inspections.");
  await page.locator("#social-title").fill(title);
  await page.locator("#social-caption").fill("Questions about an inspection report? Ask which findings need follow-up before deciding your next step.");
  await page.getByRole("button",{name:"Save draft",exact:true}).click();
  await expect(page.getByText("Editing rev 1")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button",{name:new RegExp(title)})).toBeVisible();

  await page.getByRole("link", {name:"CiteLock",exact:true}).click();
  await expect(page.getByRole("button",{name:"Advanced workspace",exact:true})).toBeEnabled();
  await page.route("**/_serverFn/**", route => route.abort("failed"));
  await page.getByRole("button",{name:"Advanced workspace",exact:true}).click();
  await expect(page.getByRole("button", {name:"Reload saved identities"})).toBeVisible();
  await expect(page.locator("#citelock-agent-name")).toHaveCount(0);
  await expect(page.getByRole("button", {name:"Retry provider configuration"})).toBeVisible();
  await page.unroute("**/_serverFn/**");
  await page.getByRole("button", {name:"Reload saved identities"}).click();
  await page.getByRole("button", {name:"Retry provider configuration"}).click();
  await page.locator("#citelock-entity").selectOption("brokerage");
  const brokerage = "Saved Brokerage " + randomUUID();
  await page.locator("#citelock-organization-name").fill(brokerage);
  await page.locator("#citelock-organization-website").fill("https://brokerage.example");
  await page.locator("#citelock-area").fill("San Diego, CA");
  await page.getByRole("button", {name:"Save subject",exact:true}).click();
  await expect(page.getByText("Subject saved to your workspace.")).toBeVisible();
  const secondDevice = await browser.newContext({baseURL:new URL(page.url()).origin});
  try {
    await secondDevice.addCookies(await page.context().cookies());
    const devicePage = await secondDevice.newPage();
    await devicePage.goto("/aieo");
    await devicePage.getByRole("button",{name:"Advanced workspace",exact:true}).click();
    await expect(devicePage.locator("#citelock-entity")).toHaveValue("brokerage");
    await expect(devicePage.locator("#citelock-organization-name")).toHaveValue(brokerage);
    await expect(devicePage.getByRole("button",{name:"Edit saved subject",exact:true})).toBeVisible();
  } finally { await secondDevice.close(); }

  const other=await browser.newContext({baseURL:new URL(page.url()).origin});
  const otherPage=await other.newPage();
  try {
    await signUp(otherPage);
    await unlock(otherPage);
    await otherPage.getByRole("link",{name:"Social Desk",exact:true}).click();
    await expect(otherPage.getByText("No drafts yet.",{exact:false})).toBeVisible();
    await expect(otherPage.getByText(title,{exact:false})).toHaveCount(0);
    await otherPage.goto("/aieo");
    await otherPage.getByRole("button",{name:"Advanced workspace",exact:true}).click();
    await expect(otherPage.locator("#citelock-agent-name")).toHaveValue("");
    await otherPage.locator("#citelock-entity").selectOption("brokerage");
    await expect(otherPage.locator("#citelock-organization-name")).toHaveValue("");
  } finally {await other.close();}
  await page.context().clearCookies();
  await page.reload();
  await expect(page).toHaveURL(/\/login/);
});


test("a shared device can see who is signed in, sign out and switch accounts", async ({ page }) => {
  await signUp(page);
  // The access gate already offers a way out before any code is redeemed.
  await expect(page.getByRole("button", { name: "Not you? Sign out" })).toBeVisible();
  await unlock(page);

  // A later visit to the sign-in page (here, a new tab) explains who is signed in
  // instead of silently opening the previous person's workspace.
  const later = await page.context().newPage();
  await later.goto("/login");
  await expect(later.getByTestId("signed-in-chooser")).toBeVisible();
  await expect(later.getByTestId("signed-in-chooser")).toContainText("@example.test");
  await later.getByRole("button", { name: "Continue to workspace", exact: true }).click();
  await expect(later.getByTestId("entitled-workspace")).toBeVisible();

  // The header account menu signs out and returns to a usable sign-in form.
  await later.getByTestId("account-menu").click();
  await expect(later.getByRole("menu")).toContainText("Signed in as");
  await later.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(later).toHaveURL(/\/login/);
  await expect(later.getByRole("button", { name: "Create account", exact: true })).toBeVisible();
  await later.goto("/marketing");
  await expect(later).toHaveURL(/\/login/);
  await later.close();
});

test("compiled production auth rejects unrelated loopback origins", async ({request}) => {
  test.skip(process.env.PLAYWRIGHT_PRODUCTION !== "1", "Development explicitly permits local dev origins.");
  const response = await request.post("/api/auth/sign-in/email", {
    headers: { Origin: "http://localhost:8080" },
    data: { email: "unrelated-origin@example.test", password: "not-a-real-password" },
  });
  expect(response.status()).toBe(403);
  expect(await response.text()).toContain("INVALID_ORIGIN");
});


test("free Citelock guide persists without MLS and upgrades the saved plan after server entitlement",async({page})=>{
  await signUp(page);
  await page.getByRole("link",{name:"Try the free Citelock visibility guide"}).click();
  await expect(page.getByTestId("free-workspace")).toBeVisible();
  await expect(page.getByRole("button",{name:"Advanced workspace",exact:true})).toBeDisabled();
  await page.locator("#guide-name").fill("Source Test Agent");
  await page.locator("#guide-area").fill("Wellington, New Zealand");
  await page.locator("#guide-website").fill("https://unavailable.example");
  await page.getByRole("button",{name:"Build my visibility guide"}).click();
  await expect(page.getByText("Free basic guide",{exact:true})).toBeVisible();
  await expect(page.getByText("website · unavailable",{exact:false})).toBeVisible();
  await expect(page.getByRole("checkbox",{name:/Mark step \d+ complete/})).toHaveCount(3);
  await page.getByRole("checkbox",{name:"Mark step 1 complete",exact:true}).check();
  await expect(page.getByText("1 of 3 marked complete")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("checkbox",{name:"Mark step 1 complete",exact:true})).toBeChecked();
  // A failed save must visibly roll back; reloading preserves the last confirmed state.
  await page.route("**/_serverFn/**",route=>route.abort("failed"));
  await page.getByRole("checkbox",{name:"Mark step 2 complete",exact:true}).check();
  await expect(page.getByText("That change was not saved. Retry; your prior progress is intact.")).toBeVisible();
  await expect(page.getByRole("checkbox",{name:"Mark step 2 complete",exact:true})).not.toBeChecked();
  await page.unroute("**/_serverFn/**");
  const downloadPromise=page.waitForEvent("download");
  await page.getByRole("button",{name:"Export guide"}).click();
  const download=await downloadPromise;
  const stream=await download.createReadStream(); const chunks:Buffer[]=[];
  for await(const chunk of stream!) chunks.push(Buffer.from(chunk));
  const text=Buffer.concat(chunks).toString("utf8");
  expect(text).toContain("Wellington, New Zealand");
  expect(text).toContain("unavailable");
  expect(text).not.toContain("Give your editor a practical discovery checklist");
  await page.getByRole("link",{name:"View full access",exact:true}).click();
  await unlock(page);
  await page.goto("/aieo");
  await expect(page.getByText("Full guide",{exact:true})).toBeVisible();
  await expect(page.getByRole("checkbox",{name:/Mark step \d+ complete/})).toHaveCount(9);
  await expect(page.getByRole("checkbox",{name:"Mark step 1 complete",exact:true})).toBeChecked();
  await expect(page.getByRole("button",{name:"Advanced workspace",exact:true})).toBeEnabled();
});

test("a visitor can explore the demo workspace without an account, and the server stays locked", async ({ page }) => {
  const unauthorized: string[] = [];
  page.on("response", response => {
    if (response.status() === 401 && new URL(response.url()).origin === "http://localhost:8132") unauthorized.push(response.url());
  });

  await page.goto("/login");
  await expect(page.getByText("First time here? Choose Create account above.")).toBeVisible();
  await page.getByTestId("open-demo").click();
  await expect(page.getByTestId("demo-banner")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("button", { name: "Demo menu" })).toBeVisible();

  // Going Back to the login page and exploring again starts the demo over.
  // (The sidebar's collapsed state is saved in the demo workspace.)
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByTestId("open-demo").click();
  await expect(page.getByTestId("demo-banner")).toBeVisible();
  await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();

  // Sample data fills client-side modules.
  await page.goto("/leads");
  await expect(page.getByTestId("demo-banner")).toBeVisible();
  await expect(page.getByText("Sarah Johnson").first()).toBeVisible();

  // Server-backed modules explain what an account unlocks instead of failing.
  await page.goto("/voice");
  await expect(page.getByRole("heading", { name: "Missed-call assistant" })).toBeVisible();
  await expect(page.getByTestId("demo-locked-notice")).toBeVisible();
  // The banner stays on screen on long pages.
  await page.mouse.wheel(0, 5000);
  await expect(page.getByTestId("demo-banner")).toBeInViewport();
  await expect(page.getByRole("button", { name: /subscribe/i })).toHaveCount(0);
  await expect(page.getByTestId("demo-locked-notice")).toContainText("Enrollment is closed to the public");

  await page.goto("/aieo");
  await expect(page.getByText("Your personalized CiteLock guide works with your own account.")).toBeVisible();
  await page.goto("/marketing");
  await expect(page.getByText("Social Desk works with your own account.")).toBeVisible();

  // No authenticated request was attempted while browsing the demo.
  expect(unauthorized).toEqual([]);

  // Leaving the demo returns to a normal signed-out login page.
  await page.getByTestId("demo-banner").getByRole("button", { name: "Exit demo" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByTestId("open-demo")).toBeVisible();
  await page.goto("/leads");
  await expect(page).toHaveURL(/\/login/);

  // The shareable /demo link (QR code) opens the demo directly, fresh.
  await page.goto("/demo");
  await expect(page.getByTestId("demo-banner")).toBeVisible();
  await page.getByTestId("demo-banner").getByRole("button", { name: "Create free account" }).click();
  await expect(page).toHaveURL(/\/login\?signup=1$/);
  await expect(page.getByRole("button", { name: "Create account with email" })).toBeVisible();
});
