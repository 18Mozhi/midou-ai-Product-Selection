const grant = document.getElementById("grant");
const status = document.getElementById("status");
let plan = null;
const refresh = document.getElementById("refresh");

async function loadIntent() {
  plan = null;
  grant.disabled = true;
  refresh.disabled = true;
  document.getElementById("origins").replaceChildren();
  document.getElementById("source").textContent = "正在读取当前后台所选来源…";
  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (!Number.isInteger(tab?.id)) throw new Error("no_tab");
    const origin = new URL(String(tab.url || "")).origin;
    if (!["https://midouai.medouai.com", "http://127.0.0.1:5173", "http://localhost:5173"].includes(origin))
      throw new Error("wrong_tab");
    const intent = await chrome.tabs.sendMessage(
      tab.id,
      { type: "SCOUTOPS_COOKIE_PERMISSION_INTENT" },
      { frameId: 0 },
    ).catch(() => { throw new Error("bridge_missing"); });
    if (!intent?.ok) throw new Error(intent?.error || "no_intent");
    const result = await chrome.runtime.sendMessage({
      type: "SCOUTOPS_COOKIE_PERMISSION_PLAN",
      payload: { tab_id: tab.id, target_origin: intent.target_origin },
    });
    if (
      !result?.ok ||
      !Array.isArray(result.data?.origins) ||
      !result.data.origins.length
    )
      throw new Error("no_plan");
    plan = result.data;
    document.getElementById("source").textContent = plan.origin;
    document.getElementById("origins").replaceChildren(
      ...plan.origins.map((origin) => {
        const item = document.createElement("li");
        item.textContent = origin;
        return item;
      }),
    );
    const allowed = await chrome.permissions.contains({
      origins: [...plan.origins],
    });
    grant.disabled = allowed;
    status.textContent = allowed
      ? "此来源已授权，请回后台手动读取。"
      : "这是你刚在后台点击读取的来源。确认无误后再授权。";
  } catch (error) {
    const code = error?.message;
    document.getElementById("source").textContent =
      code === "wrong_tab" ? "当前标签页不是本平台" :
      code === "bridge_missing" ? "当前页面尚未连接助手" :
      code === "browser_cookie_intent_missing" || code === "no_intent" ? "暂无待授权来源" :
      "来源核对未完成";
    status.textContent =
      code === "wrong_tab" ? "请切回本平台的网页登录弹窗，再打开助手。不会读取其他标签页。" :
      code === "bridge_missing" ? "更新助手后请刷新本平台页面；本次没有请求权限或读取 Cookie。" :
      code === "browser_cookie_intent_missing" || code === "no_intent" ?
      "请在本平台打开配置网页登录，选择来源及“从当前浏览器读取”，再点击重新读取来源；无需先读取 Cookie。" :
      "无法安全确认来源，请重新读取来源；不会申请未知来源权限。";
  } finally {
    refresh.disabled = false;
  }
}
refresh.addEventListener("click", loadIntent);

grant.addEventListener("click", () => {
  if (!plan || grant.disabled) return;
  grant.disabled = true;
  // Direct popup-button gesture; no async message hop before this permission request.
  const failed = () => {
    status.textContent = "授权未完成。请关闭窗口后重新打开，再由你确认授权。";
    grant.disabled = false;
  };
  try {
    chrome.permissions
      .request({ origins: [...plan.origins] })
      .then((allowed) => {
        status.textContent = allowed
          ? "授权成功。请回后台手动读取；这里不会读取 Cookie。"
          : "未授权。你可以再次确认授权，或回后台使用 Cookie 文件导入。";
        grant.disabled = allowed;
      })
      .catch(failed);
  } catch {
    failed();
  }
});

loadIntent();
