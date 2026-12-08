const BRIDGE_MARKER = 'meta[name="scoutops-browser-bridge"][content="v1"]';
let cookiePermissionIntent = null;
let liveCookieContextSeen = false;

window.addEventListener("message", async (event) => {
  if (
    event.source !== window ||
    event.origin !== location.origin ||
    event.data?.type !== "SCOUTOPS_BROWSER_BRIDGE_REQUEST" ||
    !document.querySelector(BRIDGE_MARKER)
  )
    return;
  const request = event.data;
  if (request.action === "cookies.read") {
    cookiePermissionIntent = null;
    try {
      const target = new URL(String(request.payload?.target_url || ""));
      if (target.protocol === "https:")
        cookiePermissionIntent = { origin: target.origin, createdAt: Date.now() };
    } catch {}
  }
  try {
    const response = await chrome.runtime.sendMessage({
      type: "SCOUTOPS_BROWSER_BRIDGE_REQUEST",
      request_id: request.request_id,
      action: request.action,
      payload: request.payload,
    });
    if (typeof response?.ok !== "boolean") throw new Error("browser_helper_reload_required");
    window.postMessage(
      {
        type: "SCOUTOPS_BROWSER_BRIDGE_RESULT",
        request_id: request.request_id,
        ok: Boolean(response?.ok),
        data: response?.data,
        error: response?.error,
      },
      location.origin,
    );
  } catch {
    window.postMessage(
      {
        type: "SCOUTOPS_BROWSER_BRIDGE_RESULT",
        request_id: request.request_id,
        ok: false,
        error: "browser_helper_reload_required",
      },
      location.origin,
    );
  }
});

// Document-local origin metadata survives a service-worker restart. No Cookie
// value is retained, and only this extension's permission popup may retrieve it.
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request?.type !== "SCOUTOPS_COOKIE_PERMISSION_INTENT") return false;
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("permissions.html") ||
      !document.querySelector(BRIDGE_MARKER)) {
    sendResponse({ ok: false, error: "browser_bridge_origin_forbidden" });
    return false;
  }
  // Current form selection is authoritative: opening the popup must not require
  // a failed Cookie read first. Only origin metadata is inspected, never values.
  liveCookieContextSeen ||= Boolean(
    document.querySelector('[data-scoutops-cookie-context="v1"]'),
  );
  if (liveCookieContextSeen) {
    const form = document.querySelector('dialog[open] [data-scoutops-cookie-target]');
    try {
      const target = new URL(form?.getAttribute("data-scoutops-cookie-target") || "");
      if (target.protocol === "https:") {
        sendResponse({ ok: true, target_origin: target.origin });
        return false;
      }
    } catch {}
    // File mode, cancellation, navigation or no selected source clears intent.
    cookiePermissionIntent = null;
    sendResponse({ ok: false, error: "browser_cookie_intent_missing" });
    return false;
  }
  // Compatibility for an older open platform page, still bounded to five minutes.
  if (!cookiePermissionIntent || Date.now() - cookiePermissionIntent.createdAt > 300000) {
    cookiePermissionIntent = null;
    sendResponse({ ok: false, error: "browser_cookie_intent_missing" });
    return false;
  }
  sendResponse({ ok: true, target_origin: cookiePermissionIntent.origin });
  return false;
});
