const grant = document.getElementById("grant");
const status = document.getElementById("status");
let plan = null;

async function loadIntent() {
  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (!Number.isInteger(tab?.id)) throw new Error("no_tab");
    const intent = await chrome.tabs.sendMessage(
      tab.id,
      { type: "SCOUTOPS_COOKIE_PERMISSION_INTENT" },
      { frameId: 0 },
    );
    if (!intent?.ok) throw new Error("no_intent");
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
  } catch {
    document.getElementById("source").textContent = "暂无待授权来源";
    status.textContent =
      "请回本平台刷新页面，选好来源并点击读取，再打开助手。更新助手后也需刷新页面。";
  }
}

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
