const grant = document.getElementById("grant");
const status = document.getElementById("status");
const refresh = document.getElementById("refresh");
const pageChoice = document.getElementById("source-tab");
const choiceLabel = document.getElementById("source-tab-label");
const PLATFORM_ORIGINS = new Set(["https://midouai.medouai.com", "http://127.0.0.1:5173", "http://localhost:5173"]);
const PLATFORM_PATTERNS = ["https://midouai.medouai.com/*", "http://127.0.0.1/*", "http://localhost/*"];
let plan = null;
let candidates = new Map();
let revision = 0;

function trusted(tab) {
  try { return Number.isInteger(tab?.id) && PLATFORM_ORIGINS.has(new URL(String(tab.url || "")).origin); }
  catch { return false; }
}
async function intent(tab) {
  if (!trusted(tab)) return {ok:false,error:"no_platform"};
  return chrome.tabs.sendMessage(tab.id, {type:"SCOUTOPS_COOKIE_PERMISSION_INTENT"}, {frameId:0})
    .catch(() => ({ok:false,error:"bridge_missing"}));
}
function resetPlan() {
  plan = null;
  grant.disabled = true;
  document.getElementById("origins").replaceChildren();
}
function showError(code) {
  resetPlan();
  document.getElementById("source").textContent =
    code === "no_platform" ? "未找到本平台页面" :
    code === "bridge_missing" ? "本平台页面尚未连接助手" :
    code === "browser_cookie_intent_missing" || code === "no_intent" ? "暂无待授权来源" : "来源核对未完成";
  status.textContent =
    code === "no_platform" ? "请打开本平台的配置网页登录；助手仅查找本平台页面，不会读取当前其他网站。" :
    code === "bridge_missing" ? "更新助手后需刷新本平台页面；本次没有请求权限或读取 Cookie。" :
    code === "browser_cookie_intent_missing" || code === "no_intent" ? "在本平台弹窗选择来源和“从当前浏览器读取”，再重新读取来源；无需先读取 Cookie。" :
    "无法安全确认来源，请重新读取来源；不会申请未知来源权限。";
}
async function selectCandidate(id) {
  const current = ++revision;
  resetPlan();
  const tab = candidates.get(String(id));
  if (!tab) return;
  document.getElementById("source").textContent = "正在核对所选后台页面…";
  try {
    // Re-read the live selection rather than reuse metadata captured during discovery.
    const live = await intent(tab);
    if (!live?.ok) throw new Error(live?.error || "no_intent");
    const result = await chrome.runtime.sendMessage({type:"SCOUTOPS_COOKIE_PERMISSION_PLAN",payload:{tab_id:tab.id,target_origin:live.target_origin}});
    if (!result?.ok || result.data?.origin !== live.target_origin || !Array.isArray(result.data?.origins) || !result.data.origins.length)
      throw new Error("no_plan");
    const allowed = await chrome.permissions.contains({origins:[...result.data.origins]});
    if (current !== revision) return;
    plan = result.data;
    document.getElementById("source").textContent = plan.origin;
    document.getElementById("origins").replaceChildren(...plan.origins.map(origin => {
      const li = document.createElement("li");li.textContent = origin;return li;
    }));
    grant.disabled = allowed;
    status.textContent = allowed ? "此来源已授权，请回后台手动读取。" : "已核对本平台弹窗所选来源。确认下方域名无误后授权；这里不会读取 Cookie。";
  } catch (error) { if (current === revision) showError(error?.message); }
}
async function loadIntent() {
  const current = ++revision;
  resetPlan();
  refresh.disabled = true;
  choiceLabel.hidden = true;
  pageChoice.replaceChildren();
  candidates = new Map();
  document.getElementById("source").textContent = "正在查找本平台待授权页面…";
  try {
    const [active] = await chrome.tabs.query({active:true,currentWindow:true});
    const activeIntent = trusted(active) ? await intent(active) : null;
    let pending = activeIntent?.ok ? [{tab:active,info:activeIntent}] : [];
    let failures = activeIntent ? [activeIntent] : [];
    if (!pending.length) {
      // Query only exact existing bridge hosts, then enforce origin/port before messaging.
      const tabs = await chrome.tabs.query({url:[...PLATFORM_PATTERNS]});
      const unique = [...new Map(tabs.filter(trusted).filter(t=>t.id!==active?.id).map(t=>[t.id,t])).values()];
      const checked = await Promise.all(unique.map(async tab=>({tab,info:await intent(tab)})));
      pending = checked.filter(p=>p.info?.ok);
      failures = failures.concat(checked.map(p=>p.info));
    }
    if (current !== revision) return;
    if (!pending.length) {
      const code = failures.some(f=>f?.error==="bridge_missing") ? "bridge_missing" : failures.length ? "browser_cookie_intent_missing" : "no_platform";
      showError(code);return;
    }
    candidates = new Map(pending.map(p=>[String(p.tab.id),p.tab]));
    if (pending.length===1) { await selectCandidate(pending[0].tab.id);return; }
    const placeholder=document.createElement("option");placeholder.value="";placeholder.textContent="请选择，避免授权错来源";placeholder.selected=true;placeholder.disabled=true;
    pageChoice.replaceChildren(placeholder,...pending.map((p,index)=>{const option=document.createElement("option");option.value=String(p.tab.id);option.textContent=`${p.info.target_origin} · 后台页 ${index+1}`;return option;}));
    pageChoice.value="";
    choiceLabel.hidden=false;
    document.getElementById("source").textContent="请选择待授权页面";
    status.textContent="找到多个本平台待授权页面，不会自动选择或授权。请在上方明确选择，再核对域名。";
  } catch (error) { if (current===revision) showError(error?.message); }
  finally { refresh.disabled=false; }
}
refresh.addEventListener("click",loadIntent);
pageChoice.addEventListener("change",()=>{void selectCandidate(pageChoice.value);});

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
