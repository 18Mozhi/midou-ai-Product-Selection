import type { Page } from "playwright";
import {
  requestAmazonDeliveryContext,
  AmazonDeliveryRequestError,
} from "./amazon-delivery-request.js";

/** Only an explicitly bound, encrypted Amazon cookie bundle may opt in. */
export function validAmazonAdministratorCookies(value: unknown, now = Date.now()): boolean {
  if (!Array.isArray(value) || !value.length || value.length > 500) return false;
  const names = new Set<string>();
  for (const cookie of value) {
    if (
      !cookie ||
      typeof cookie !== "object" ||
      typeof cookie.name !== "string" ||
      typeof cookie.value !== "string" ||
      !cookie.name ||
      cookie.name.length > 128 ||
      cookie.value.length > 8192 ||
      /[\r\n\0]/.test(cookie.name + cookie.value) ||
      ![".amazon.com", "amazon.com", ".www.amazon.com", "www.amazon.com"].includes(cookie.domain) ||
      typeof cookie.path !== "string" ||
      !cookie.path.startsWith("/") ||
      cookie.path.length > 1024 ||
      (cookie.expires !== undefined &&
        (typeof cookie.expires !== "number" ||
          !Number.isFinite(cookie.expires) ||
          (cookie.expires !== -1 && cookie.expires * 1000 <= now)))
    )
      return false;
    if (
      cookie.value &&
      cookie.path === "/" &&
      cookie.secure !== false &&
      (cookie.expires === undefined || cookie.expires === -1 || cookie.expires * 1000 > now)
    )
      names.add(cookie.name);
  }
  return names.has("at-main") && names.has("sess-at-main");
}

/** Prove the authorized observation region; prepare only this collection session. */
export async function assertAmazonAdministratorDelivery(
  page: Page,
  postal: string,
  guard: () => Promise<void>,
  prepare?: {
    timeoutMs: number;
    reread: () => Promise<void>;
    reportStep?: (step: string) => void;
  },
) {
  const assertIdentity = async () => {
    await guard();
    if (new URL(page.url()).origin !== "https://www.amazon.com")
      throw new Error("amazon_cookie_origin_invalid");
    if (
      !validAmazonAdministratorCookies(await page.context().cookies("https://www.amazon.com/")) ||
      (await page
        .getByRole("link", { name: "Hello, sign in Account & Lists", exact: true })
        .isVisible())
    )
      throw new Error("amazon_administrator_session_expired");
  };
  await assertIdentity();
  const header = page.locator("#glow-ingress-block");
  const postalPattern = new RegExp(`\\b${postal}\\b`);
  if (prepare && !(await header.filter({ hasText: postalPattern }).isVisible())) {
    prepare.reportStep?.("administrator_region_request");
    // Only the provider-issued GLUX modal/CSRF chain and LOCATION_INPUT ZIP.
    // No address ID, address-book endpoint or persisted credential write.
    if (await requestAmazonDeliveryContext(page, postal, prepare.timeoutMs)) {
      await assertIdentity();
      prepare.reportStep?.("administrator_region_reread");
      await prepare.reread();
      await assertIdentity();
    }
  }
  prepare?.reportStep?.("administrator_region_verify");
  try {
    await page
      .locator("#glow-ingress-block")
      .filter({ hasText: new RegExp(`\\b${postal}\\b`) })
      .waitFor({ state: "visible" });
  } catch (error) {
    // A loaded page with an unproven destination is not a network timeout or
    // proof of expired credentials. Keep the original wait and fail closed.
    await guard();
    if (error instanceof Error && error.name === "TimeoutError")
      throw new AmazonDeliveryRequestError(
        "dependency_failed",
        "amazon_delivery_postal_unverified",
        false,
      );
    throw error;
  }
  await guard();
}
