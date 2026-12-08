<script setup lang="ts">
import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  reactive,
  ref,
  useId,
  watch,
} from "vue";
import { ApiClientError, createApiClient } from "../api-client";
import { useModalDialog } from "../use-modal-dialog";
import {
  beginCredentialWrite,
  consumeCredentialWriteSettlement,
  credentialWriteOperation,
  finishCredentialWrite,
  settleCredentialWrite,
  type CredentialWriteSettlement,
} from "../credential-write-coordinator";
import UiStatePanel from "./UiStatePanel.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import AmazonCookieSessionControl from "./AmazonCookieSessionControl.vue";
import ResponsiveDataView from "./ResponsiveDataView.vue";
import "../credential-assets.css";
import "../credential-login.css";
import "../credential-assets-c.css";
import "../credential-assets-page-c.css";
import "../credential-login-dialog.css";
type State = "loading" | "ready" | "empty" | "error" | "expired" | "forbidden" | "blocked";
type EditorKind = "asset" | "rotate" | "profile" | "login";
type LoginSaveStage = "idle" | "asset" | "profile" | "partial" | "unknown";
interface WriteResult<T> {
  data: T | null;
  error: ApiClientError | null;
  requestId: string;
}
interface Asset {
  id: string;
  provider_id: string;
  name: string;
  kind: string;
  status: "active" | "revoked";
  key_version: string;
  fingerprint: string;
  expires_at: string | null;
  rotated_at: string | null;
  version: number;
  updated_at: string;
}
interface Profile {
  id: string;
  provider_id: string;
  credential_asset_id: string;
  code: string;
  name: string;
  browser_family: "chromium";
  locale: string;
  timezone: string;
  status: string;
  version: number;
  updated_at: string;
}
interface Provider {
  id: string;
  code: string;
  name: string;
  target_url: string;
  access_mode: string;
}
const props = defineProps<{ apiBaseUrl: string; simplified?: boolean }>(),
  fieldIdPrefix = useId(),
  nativeFieldErrors = reactive<Record<string, string>>({}),
  request = createApiClient(props.apiBaseUrl),
  state = ref<State>("loading"),
  assets = ref<Asset[]>([]),
  profiles = ref<Profile[]>([]),
  providers = ref<Provider[]>([]),
  requestId = ref(""),
  readFailureRequestId = ref(""),
  message = ref(""),
  editor = ref<EditorKind | null>(null),
  selected = ref<Asset | null>(null),
  revokeTarget = ref<Asset | null>(null),
  saving = ref(false),
  refreshing = ref(false),
  lastUpdatedAt = ref<string | null>(null),
  refreshNotice = ref(""),
  refreshNoticeTone = ref<"info" | "success" | "danger">("success"),
  refreshNoticeRequestId = ref(""),
  editorPanel = ref<HTMLElement | null>(null),
  loginFileName = ref(""),
  loginPayload = ref(""),
  loginProvider = ref<Provider | null>(null),
  loginMode = ref<"cookie_file" | "archive" | "browser">("cookie_file"),
  loginMaterialBusy = ref(false),
  loginSaveStage = ref<LoginSaveStage>("idle"),
  assetForm = reactive({
    provider_id: "",
    name: "",
    kind: "api_key",
    encoding: "utf8",
    value: "",
    expires_at: "",
  }),
  profileForm = reactive({
    provider_id: "",
    credential_asset_id: "",
    code: "",
    name: "",
    browser_family: "chromium",
    locale: "en-US",
    timezone: "America/Los_Angeles",
    status: "disabled",
  });
let activeController: AbortController | null = null,
  editorGeneration = 0,
  loginMaterialGeneration = 0,
  loginMaterialController: AbortController | null = null,
  readGeneration = 0,
  pageVisit = 0,
  revokeGeneration = 0,
  pageActive = true,
  resumeRead = false,
  writeUiReady = false,
  settlingWriteId: number | null = null;
const {
  dialogElement: editorDialog,
  handleCancel: handleEditorCancel,
  discardReturnFocus: discardEditorReturnFocus,
} = useModalDialog(
  () => Boolean(editor.value),
  () => closeEditor(),
);
function nativeFieldErrorId(field: string) {
  return `${fieldIdPrefix}-${field.replaceAll(".", "-")}-error`;
}
function nativeFieldLabelId(field: string) {
  return `${fieldIdPrefix}-${field.replaceAll(".", "-")}-label`;
}
function nativeFieldHelperId(field: string) {
  return `${fieldIdPrefix}-${field.replaceAll(".", "-")}-help`;
}
function nativeFieldDescribedBy(field: string, helperId?: string) {
  return [helperId, nativeFieldErrors[field] ? nativeFieldErrorId(field) : ""]
    .filter(Boolean)
    .join(" ");
}
function clearNativeFieldErrors() {
  for (const field of Object.keys(nativeFieldErrors)) delete nativeFieldErrors[field];
}
function captureNativeFieldError(event: Event) {
  const control = event.target;
  if (
    !(control instanceof HTMLInputElement || control instanceof HTMLSelectElement) ||
    control.validity.valid
  )
    return;
  const field = control.dataset.fieldError;
  if (field) nativeFieldErrors[field] = control.validationMessage || "请检查此字段。";
}
function updateNativeFieldError(field: string, event: Event) {
  const control = event.target;
  if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement)) return;
  if (control.validity.valid) delete nativeFieldErrors[field];
  else nativeFieldErrors[field] = control.validationMessage || "请检查此字段。";
}
const visibleAssets = computed(() =>
  props.simplified
    ? assets.value.filter(
        (a) =>
          a.provider_id === providers.value.find((p) => p.code === "amazon_product")?.id &&
          a.kind === "cookie_bundle" &&
          a.status === "active",
      )
    : assets.value,
);
const failure = (s: number): State =>
    s === 401
      ? "expired"
      : s === 403
        ? "forbidden"
        : [408, 425, 429, 502, 503, 504].includes(s)
          ? "blocked"
          : "error",
  writeBusy = computed(() => saving.value || credentialWriteOperation.value !== null),
  browserAssets = computed(() =>
    assets.value.filter(
      (item) =>
        ["browser_profile", "cookie_bundle"].includes(item.kind) && item.status === "active",
    ),
  ),
  loginProviders = computed(() =>
    providers.value.filter((item) => item.access_mode === "authenticated_browser"),
  ),
  loginImportProviders = computed(() =>
    providers.value.filter(
      (item) => item.access_mode === "authenticated_browser" || item.code === "amazon_product",
    ),
  ),
  loginIsAmazon = computed(() => loginProvider.value?.code === "amazon_product"),
  loginNeedsAuthentication = computed(
    () => loginProvider.value?.access_mode === "authenticated_browser",
  ),
  loginControlsLocked = computed(
    () =>
      writeBusy.value ||
      loginMaterialBusy.value ||
      !["idle", "asset", "profile"].includes(loginSaveStage.value),
  ),
  pendingWriteNotice = computed(() =>
    credentialWriteOperation.value?.label && !editor.value && !revokeTarget.value
      ? `${credentialWriteOperation.value.label}仍在等待服务器响应，暂时不能开始新的凭证修改。`
      : "",
  ),
  compatibilityRows = computed(() =>
    loginProviders.value.map((provider) => {
      const providerAssets = assets.value.filter(
          (asset) =>
            asset.provider_id === provider.id &&
            ["browser_profile", "cookie_bundle"].includes(asset.kind) &&
            asset.status === "active",
        ),
        validAssetIds = new Set(
          providerAssets
            .filter(
              (asset) => !asset.expires_at || new Date(asset.expires_at).getTime() > Date.now(),
            )
            .map((asset) => asset.id),
        ),
        providerProfiles = profiles.value.filter((profile) => profile.provider_id === provider.id),
        compatibleProfiles = providerProfiles.filter(
          (profile) =>
            profile.status === "active" && validAssetIds.has(profile.credential_asset_id),
        );
      return {
        provider,
        assets: providerAssets,
        profiles: providerProfiles,
        status: compatibleProfiles.length
          ? "可用于登录采集"
          : providerAssets.length
            ? "待关联有效运行档案"
            : "待配置登录资料",
        ready: compatibleProfiles.length > 0,
      };
    }),
  ),
  lastUpdatedLabel = computed(() =>
    lastUpdatedAt.value
      ? new Date(lastUpdatedAt.value).toLocaleTimeString("zh-CN", { hour12: false })
      : "尚未完成读取",
  );
const kindText = (value: string) =>
  (
    ({
      api_key: "接口密钥",
      account_secret: "账号密码",
      cookie_bundle: "登录状态",
      private_key: "私钥",
      browser_profile: "网页登录档案",
    }) as Record<string, string>
  )[value] ?? "其他凭证";
const statusText = (value: string) =>
  (({ active: "可用", revoked: "已撤销", disabled: "已停用" }) as Record<string, string>)[value] ??
  value;
const providerName = (providerId: string) =>
  providers.value.find((provider) => provider.id === providerId)?.name ?? "未知来源";
const assetName = (assetId: string) =>
  assets.value.find((asset) => asset.id === assetId)?.name ?? "凭证引用不可用";
async function load() {
  if (refreshing.value) return false;
  const generation = ++readGeneration,
    preserve = lastUpdatedAt.value !== null;
  if (!preserve) state.value = "loading";
  refreshing.value = true;
  message.value = "";
  readFailureRequestId.value = "";
  refreshNotice.value = "";
  refreshNoticeRequestId.value = "";
  const controller = new AbortController();
  activeController = controller;
  const timer = window.setTimeout(() => controller.abort(), 12_000);
  try {
    const [nextAssets, nextProfiles, nextProviders] = await Promise.all([
      request<Asset[]>("/platform/credential-assets", { signal: controller.signal }),
      request<Profile[]>("/platform/crawler-profiles", { signal: controller.signal }),
      request<Provider[]>("/platform/credential-provider-options", {
        signal: controller.signal,
      }),
    ]);
    if (!pageActive || generation !== readGeneration || controller.signal.aborted) return false;
    assets.value = nextAssets.data;
    profiles.value = nextProfiles.data;
    providers.value = nextProviders.data;
    requestId.value = nextProviders.request_id;
    readFailureRequestId.value = "";
    state.value = assets.value.length || profiles.value.length ? "ready" : "empty";
    lastUpdatedAt.value = new Date().toISOString();
    if (preserve) {
      refreshNoticeTone.value = "success";
      refreshNotice.value = "凭证元数据与运行档案已刷新。";
    }
    return true;
  } catch (error) {
    if (!pageActive || generation !== readGeneration) return false;
    const apiError = error instanceof ApiClientError ? error : null;
    const timedOut = error instanceof DOMException && error.name === "AbortError";
    readFailureRequestId.value = apiError?.requestId ?? "";
    message.value = timedOut
      ? "读取超过 12 秒，请稍后重试。"
      : (apiError?.actionHint ?? "网络连接异常，请稍后重试。");
    if (preserve) {
      refreshNoticeTone.value = "danger";
      refreshNotice.value = timedOut
        ? "刷新超过 12 秒，已保留上一次成功读取的数据。"
        : `${message.value} 已保留上一次成功读取的数据。`;
      refreshNoticeRequestId.value = readFailureRequestId.value;
    } else state.value = failure(apiError?.status ?? (timedOut ? 504 : 503));
    return false;
  } finally {
    window.clearTimeout(timer);
    if (generation === readGeneration) {
      if (activeController === controller) activeController = null;
      refreshing.value = false;
    }
  }
}
function focusEditor() {
  void nextTick(() => {
    window.requestAnimationFrame(() => {
      editorPanel.value
        ?.querySelector<HTMLElement>(
          ".credential-fields input, .credential-fields select, .credential-fields textarea",
        )
        ?.focus();
    });
  });
}
function invalidateLoginMaterial() {
  loginMaterialGeneration += 1;
  loginMaterialController?.abort();
  loginMaterialController = null;
  loginMaterialBusy.value = false;
  loginFileName.value = "";
  loginPayload.value = "";
}
function finishCloseEditor() {
  editorGeneration += 1;
  clearNativeFieldErrors();
  invalidateLoginMaterial();
  editor.value = null;
  selected.value = null;
  assetForm.value = "";
  loginSaveStage.value = "idle";
}
function closeEditor() {
  if (writeBusy.value) return;
  finishCloseEditor();
}
function resetLoginMaterialContext() {
  invalidateLoginMaterial();
  if (loginIsAmazon.value && loginMode.value === "archive") loginMode.value = "cookie_file";
  message.value = "来源或导入方式已变化，请重新准备登录材料。";
}
function trapEditorFocus(event: KeyboardEvent) {
  const focusable = Array.from(
    editorPanel.value?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    ) ?? [],
  ).filter((element) => {
    const style = window.getComputedStyle(element);
    return (
      !element.matches(":disabled") &&
      !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
      element.getClientRects().length > 0 &&
      style.visibility !== "hidden" &&
      style.visibility !== "collapse"
    );
  });
  if (!focusable.length) return;
  const first = focusable[0],
    last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  }
}
function openAsset() {
  if (writeBusy.value) return;
  clearNativeFieldErrors();
  editorGeneration += 1;
  editor.value = "asset";
  selected.value = null;
  message.value = "";
  Object.assign(assetForm, {
    provider_id: providers.value[0]?.id ?? "",
    name: "",
    kind: "api_key",
    encoding: "utf8",
    value: "",
    expires_at: "",
  });
  focusEditor();
}
function openRotate(asset: Asset) {
  if (writeBusy.value) return;
  clearNativeFieldErrors();
  editorGeneration += 1;
  editor.value = "rotate";
  selected.value = asset;
  message.value = "";
  assetForm.value = "";
  assetForm.encoding = "utf8";
  assetForm.expires_at = asset.expires_at
    ? new Date(asset.expires_at).toISOString().slice(0, 16)
    : "";
  focusEditor();
}
function openProfile() {
  if (writeBusy.value) return;
  clearNativeFieldErrors();
  editorGeneration += 1;
  editor.value = "profile";
  selected.value = null;
  message.value = "";
  const candidate = browserAssets.value[0];
  Object.assign(profileForm, {
    provider_id: candidate?.provider_id ?? providers.value[0]?.id ?? "",
    credential_asset_id: candidate?.id ?? "",
    code: "",
    name: "",
    browser_family: "chromium",
    locale: "en-US",
    timezone: "America/Los_Angeles",
    status: "disabled",
  });
  focusEditor();
}
function openLogin(provider?: Provider) {
  if (writeBusy.value) return;
  clearNativeFieldErrors();
  editorGeneration += 1;
  invalidateLoginMaterial();
  loginProvider.value = provider ?? loginProviders.value[0] ?? null;
  loginMode.value = "cookie_file";
  loginSaveStage.value = "idle";
  message.value = "";
  editor.value = "login";
  focusEditor();
}
function openAmazonLogin() {
  const provider = providers.value.find((item) => item.code === "amazon_product");
  if (provider) openLogin(provider);
}
async function chooseLoginArchive(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  invalidateLoginMaterial();
  const generation = loginMaterialGeneration,
    providerId = loginProvider.value?.id ?? null,
    mode = loginMode.value;
  if (!file) return;
  if (mode === "archive") {
    if (!file.name.toLowerCase().endsWith(".tar.gz")) {
      message.value = "完整浏览器档案请选择 .tar.gz 文件。";
      return;
    }
    if (file.size > 6_000_000) {
      message.value = "浏览器档案压缩后不能超过 6 兆字节。";
      return;
    }
  } else {
    if (!/\.(json|txt|cookies)$/i.test(file.name)) {
      message.value = "Cookie 请上传 .json、.txt 或 .cookies 文件。";
      return;
    }
    if (file.size > 2_000_000) {
      message.value = "Cookie 文件不能超过 2 兆字节。";
      return;
    }
  }
  loginMaterialBusy.value = true;
  message.value = "正在读取所选登录材料…";
  try {
    const payload =
      mode === "archive"
        ? await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ""));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
          }).then((dataUrl) => dataUrl.slice(dataUrl.indexOf(",") + 1))
        : await file.text();
    if (
      generation !== loginMaterialGeneration ||
      editor.value !== "login" ||
      loginProvider.value?.id !== providerId ||
      loginMode.value !== mode
    )
      return;
    loginPayload.value = payload;
    loginFileName.value = file.name;
    message.value = `已读取导入材料：${file.name}。内容不会在页面回显。`;
  } catch {
    if (generation === loginMaterialGeneration && editor.value === "login")
      message.value = "登录材料读取失败，请重新选择文件。";
  } finally {
    if (generation === loginMaterialGeneration) loginMaterialBusy.value = false;
  }
}
function openLoginPage() {
  const url = loginProvider.value?.target_url;
  if (!url?.startsWith("http")) {
    message.value = "该来源还没有可打开的登录页面。";
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
function browserBridge<T>(
  action: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs = 15000,
) {
  return new Promise<T>((resolve, reject) => {
    const request_id = crypto.randomUUID();
    let timeout = 0;
    const cleanup = () => {
      window.clearTimeout(timeout);
      window.removeEventListener("message", receive);
      signal?.removeEventListener("abort", abort);
    };
    function abort() {
      cleanup();
      reject(new DOMException("Browser helper request aborted", "AbortError"));
    }
    function receive(event: MessageEvent) {
      if (
        event.source !== window ||
        event.origin !== location.origin ||
        event.data?.type !== "SCOUTOPS_BROWSER_BRIDGE_RESULT" ||
        event.data?.request_id !== request_id
      )
        return;
      cleanup();
      if (!event.data.ok) reject(new Error(String(event.data.error || "browser_helper_failed")));
      else resolve(event.data.data as T);
    }
    if (signal?.aborted) {
      abort();
      return;
    }
    window.addEventListener("message", receive);
    signal?.addEventListener("abort", abort, { once: true });
    timeout = window.setTimeout(() => {
      cleanup();
      reject(
        new Error(
          action === "bridge.ping"
            ? "browser_helper_unavailable"
            : "browser_helper_response_timeout",
        ),
      );
    }, timeoutMs);
    window.postMessage(
      {
        type: "SCOUTOPS_BROWSER_BRIDGE_REQUEST",
        request_id,
        action,
        payload,
      },
      location.origin,
    );
  });
}
async function acquireBrowserCookies() {
  if (loginMaterialBusy.value || writeBusy.value || loginSaveStage.value !== "idle") return;
  const provider = loginProvider.value;
  if (!provider?.target_url?.startsWith("http")) {
    message.value = "请先选择有真实网址的来源。";
    return;
  }
  invalidateLoginMaterial();
  const generation = loginMaterialGeneration,
    providerId = provider.id;
  loginMaterialController = new AbortController();
  loginMaterialBusy.value = true;
  message.value = "正在从当前浏览器读取所选来源的登录材料…";
  try {
    try {
      const helper = await browserBridge<{
        protocol: number;
        version: string;
        cookie_permission_flow?: string;
      }>("bridge.ping", {}, loginMaterialController.signal, 1500);
      if (helper.protocol !== 1 || helper.cookie_permission_flow !== "extension_popup")
        throw new Error("browser_helper_upgrade_required");
    } catch (error) {
      if (error instanceof Error && error.message === "browser_action_unsupported")
        throw new Error("browser_helper_upgrade_required");
      throw error;
    }
    if (generation !== loginMaterialGeneration || loginProvider.value?.id !== providerId) return;
    const result = await browserBridge<{ cookies: unknown[] }>(
      "cookies.read",
      { target_url: provider.target_url },
      loginMaterialController.signal,
    );
    if (
      generation !== loginMaterialGeneration ||
      editor.value !== "login" ||
      loginProvider.value?.id !== providerId ||
      loginMode.value !== "browser"
    )
      return;
    loginPayload.value = JSON.stringify(result.cookies);
    loginFileName.value = `浏览器读取 · ${result.cookies.length} 条 Cookie`;
    loginMode.value = "browser";
    message.value = `已读取 ${result.cookies.length} 条 Cookie；确认来源后点击“加密保存并启用”。`;
  } catch (error) {
    if (
      generation !== loginMaterialGeneration ||
      editor.value !== "login" ||
      (error instanceof DOMException && error.name === "AbortError")
    )
      return;
    message.value =
      error instanceof Error && error.message === "browser_cookie_empty"
        ? "当前浏览器没有这个来源可用的 Cookie。请先在刚打开的来源页面完成登录，再重新读取。"
        : error instanceof Error && error.message === "browser_helper_unavailable"
          ? "没有连接到浏览器助手。请下载并解压助手，在 Chrome 扩展程序中加载解压后的目录，再刷新本平台页面。"
          : error instanceof Error && error.message === "browser_helper_response_timeout"
            ? "助手已连接，但读取未在 15 秒内完成。请检查 Chrome 的来源授权提示，再手动重新读取；不会自动重试或保存。"
            : error instanceof Error && error.message === "browser_cookie_permission_required"
              ? "助手已连接，但尚未获得当前来源权限。请点击 Chrome 工具栏中的“ai选品浏览器助手”图标，在授权窗口核对来源并点击“确认授权此来源”，再回后台点读取；授权不会读取 Cookie。"
              : error instanceof Error && error.message === "browser_helper_upgrade_required"
                ? "当前助手版本过旧。请下载 1.0.5 或更新版本，在扩展程序中重新加载，并刷新本平台页面。"
                : error instanceof Error && error.message === "browser_helper_reload_required"
                  ? "助手刚更新或已失去连接，请先刷新本平台页面再读取。"
                  : "浏览器助手未能完成读取。请确认来源权限后重新读取；不会自动重试或保存 Cookie。";
  } finally {
    if (generation === loginMaterialGeneration) {
      loginMaterialBusy.value = false;
      loginMaterialController = null;
    }
  }
}
async function writeOutcome<T = any>(
  path: string,
  body: unknown,
  isCurrent: () => boolean = () => true,
): Promise<WriteResult<T>> {
  saving.value = true;
  if (isCurrent()) message.value = "";
  try {
    const response = await request<T>(path, { method: "POST", body });
    if (isCurrent()) requestId.value = response.request_id;
    return { data: response.data, error: null, requestId: response.request_id };
  } catch (error) {
    const apiError = error instanceof ApiClientError ? error : null;
    if (isCurrent()) {
      requestId.value = apiError?.requestId ?? requestId.value;
      message.value = apiError?.actionHint ?? "依赖不可用，未写入";
    }
    return { data: null, error: apiError, requestId: apiError?.requestId ?? "" };
  } finally {
    saving.value = false;
    if (isCurrent()) assetForm.value = "";
  }
}
function beginOwnedWrite(label: string) {
  const id = beginCredentialWrite(label);
  if (id === null) return null;
  refreshNotice.value = "";
  refreshNoticeRequestId.value = "";
  return id;
}
function detachedSettlement<T>(
  label: string,
  result: WriteResult<T>,
  override: Partial<Pick<CredentialWriteSettlement, "outcome" | "message">> = {},
): CredentialWriteSettlement {
  return {
    label,
    outcome:
      override.outcome ?? (result.data ? "success" : result.error?.status ? "failure" : "unknown"),
    actionHint: result.error?.actionHint ?? "",
    message: override.message ?? "",
    requestId: result.requestId,
  };
}
async function applyDetachedWriteSettlement(
  settlement: CredentialWriteSettlement,
): Promise<boolean> {
  if (!pageActive) return false;
  if (settlement.outcome === "failure") {
    refreshNoticeTone.value = "danger";
    refreshNotice.value = settlement.actionHint || `${settlement.label}未完成，请重新打开后重试。`;
    refreshNoticeRequestId.value = settlement.requestId;
    return true;
  }
  const refreshed = await load();
  if (!pageActive) return false;
  refreshNoticeTone.value = settlement.outcome === "success" && refreshed ? "success" : "danger";
  refreshNotice.value = settlement.message
    ? refreshed
      ? `${settlement.message} 当前资料已重新读取。`
      : `${settlement.message} 当前资料未能刷新，请稍后点击“刷新数据”核对。`
    : settlement.outcome === "success"
      ? refreshed
        ? `${settlement.label}已完成，当前凭证资料已重新读取。`
        : `${settlement.label}已完成，但当前资料未能刷新，请点击“刷新数据”重试。`
      : refreshed
        ? `${settlement.label}结果暂时无法确认，已重新读取当前资料；请核对后再操作。`
        : `${settlement.label}结果暂时无法确认，当前资料也未能刷新；请稍后点击“刷新数据”核对，避免重复提交。`;
  refreshNoticeRequestId.value = settlement.requestId;
  return true;
}
async function reconcileCredentialWrite() {
  const current = credentialWriteOperation.value;
  if (!writeUiReady || !pageActive || !current?.settlement || settlingWriteId === current.id)
    return;
  settlingWriteId = current.id;
  let consumed = false;
  try {
    consumed = await applyDetachedWriteSettlement(current.settlement);
    if (consumed) consumeCredentialWriteSettlement(current.id);
  } finally {
    if (settlingWriteId === current.id) settlingWriteId = null;
    if (
      !consumed &&
      pageActive &&
      credentialWriteOperation.value?.id === current.id &&
      credentialWriteOperation.value.settlement
    )
      queueMicrotask(() => void reconcileCredentialWrite());
  }
}
watch(credentialWriteOperation, () => void reconcileCredentialWrite());
async function settleDetachedWrite<T>(
  operationId: number,
  label: string,
  result: WriteResult<T>,
  override?: Partial<Pick<CredentialWriteSettlement, "outcome" | "message">>,
) {
  settleCredentialWrite(operationId, detachedSettlement(label, result, override));
}
async function saveAsset() {
  if (writeBusy.value) return;
  const submittedEditor = editor.value;
  if (submittedEditor !== "asset" && submittedEditor !== "rotate") return;
  const selectedId = selected.value?.id ?? "",
    generation = editorGeneration,
    visit = pageVisit,
    label = submittedEditor === "rotate" ? "凭证资料轮换" : "凭证资产保存",
    isCurrent = () =>
      pageActive &&
      pageVisit === visit &&
      editorGeneration === generation &&
      editor.value === submittedEditor &&
      (submittedEditor !== "rotate" || selected.value?.id === selectedId);
  const operationId = beginOwnedWrite(label);
  if (operationId === null) return;
  const result =
    submittedEditor === "rotate" && selected.value
      ? await writeOutcome(
          `/platform/credential-assets/${selected.value.id}/rotate`,
          {
            secret_payload: {
              encoding: assetForm.encoding,
              value: assetForm.value,
            },
            expected_version: selected.value.version,
            expires_at: assetForm.expires_at ? new Date(assetForm.expires_at).toISOString() : null,
          },
          isCurrent,
        )
      : await writeOutcome(
          "/platform/credential-assets",
          {
            provider_id: assetForm.provider_id,
            name: assetForm.name,
            kind: assetForm.kind,
            secret_payload: {
              encoding: assetForm.encoding,
              value: assetForm.value,
            },
            expires_at: assetForm.expires_at ? new Date(assetForm.expires_at).toISOString() : null,
          },
          isCurrent,
        );
  if (!isCurrent()) {
    await settleDetachedWrite(operationId, label, result);
    return;
  }
  finishCredentialWrite(operationId);
  if (result.data) {
    finishCloseEditor();
    await load();
  }
}
async function saveProfile() {
  if (writeBusy.value) return;
  const generation = editorGeneration,
    visit = pageVisit,
    label = "运行档案关联",
    isCurrent = () =>
      pageActive &&
      pageVisit === visit &&
      editorGeneration === generation &&
      editor.value === "profile";
  const operationId = beginOwnedWrite(label);
  if (operationId === null) return;
  const result = await writeOutcome<Profile>("/platform/crawler-profiles", profileForm, isCurrent);
  if (!isCurrent()) {
    await settleDetachedWrite(operationId, label, result);
    return;
  }
  finishCredentialWrite(operationId);
  if (result.data) {
    finishCloseEditor();
    await load();
  }
}
async function saveLogin() {
  if (writeBusy.value) return;
  const provider = loginProvider.value;
  if (!provider || !loginPayload.value) return;
  if (provider.code === "amazon_product" && loginMode.value === "archive") {
    message.value = "Amazon 登录采集仅接受 Cookie，请选择 Cookie 导入方式。";
    return;
  }
  const generation = editorGeneration,
    visit = pageVisit,
    isCurrent = () =>
      pageActive &&
      pageVisit === visit &&
      editor.value === "login" &&
      editorGeneration === generation,
    mode = loginMode.value,
    payload = loginPayload.value,
    stamp = Date.now().toString(36),
    codeBase =
      provider.code
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "")
        .slice(0, 45) || "source";
  const operationId = beginOwnedWrite("网页登录档案保存");
  if (operationId === null) return;
  loginSaveStage.value = "asset";
  const assetResult = await writeOutcome<Asset>(
    "/platform/credential-assets",
    {
      provider_id: provider.id,
      name: `${provider.name} ${mode === "archive" ? "浏览器" : "Cookie"}登录档案`,
      kind: mode === "archive" ? "browser_profile" : "cookie_bundle",
      secret_payload: {
        encoding: mode === "archive" ? "base64" : "utf8",
        value: payload,
      },
      expires_at: null,
    },
    isCurrent,
  );
  if (!assetResult.data) {
    if (!isCurrent()) {
      await settleDetachedWrite(
        operationId,
        "凭证资产写入",
        assetResult,
        assetResult.error?.status === 0
          ? {
              outcome: "unknown",
              message:
                "凭证资产写入结果暂时无法确认。请核对当前资料后再操作，避免重新导入或重复提交。",
            }
          : undefined,
      );
      return;
    }
    finishCredentialWrite(operationId);
    if (assetResult.error?.status === 0) {
      invalidateLoginMaterial();
      loginSaveStage.value = "unknown";
      message.value =
        "凭证资产写入结果暂时无法确认，可能已经保存。请关闭此窗口并刷新数据后核对；不要重新导入或重复提交。";
    } else loginSaveStage.value = "idle";
    return;
  }
  if (provider.code === "amazon_product") {
    const receipt = `Amazon 登录 Cookie 已加密保存（资产 ${assetResult.data.id}）；尚未绑定。请在“Amazon 采集会话”选择该凭证并确认切换。`;
    if (!isCurrent()) {
      await settleDetachedWrite(operationId, "Amazon Cookie 保存", assetResult, {
        outcome: "success",
        message: receipt,
      });
      return;
    }
    invalidateLoginMaterial();
    loginSaveStage.value = "idle";
    finishCredentialWrite(operationId);
    finishCloseEditor();
    const refreshed = await load();
    if (!pageActive || pageVisit !== visit) return;
    refreshNotice.value = refreshed
      ? receipt
      : `${receipt} 当前资料未能刷新，请点击“刷新数据”核对，不要重复导入。`;
    refreshNoticeTone.value = refreshed ? "success" : "danger";
    refreshNoticeRequestId.value = assetResult.requestId;
    return;
  }
  if (isCurrent()) {
    invalidateLoginMaterial();
    loginSaveStage.value = "profile";
  }
  const profileResult = await writeOutcome<Profile>(
    "/platform/crawler-profiles",
    {
      provider_id: provider.id,
      credential_asset_id: assetResult.data.id,
      code: `${codeBase}_login_${stamp}`.slice(0, 80),
      name: `${provider.name} 网页采集档案`,
      browser_family: "chromium",
      locale: "zh-CN",
      timezone: "Asia/Shanghai",
      status: "active",
    },
    isCurrent,
  );
  if (!isCurrent()) {
    if (profileResult.data)
      await settleDetachedWrite(operationId, "网页登录档案保存", profileResult);
    else if (profileResult.error?.status === 0)
      await settleDetachedWrite(operationId, "运行档案写入", profileResult, {
        outcome: "unknown",
        message:
          "加密档案已保存，但运行档案写入结果暂时无法确认。请核对当前资料后再操作，避免重新导入或重复关联。",
      });
    else
      await settleDetachedWrite(operationId, "运行档案创建", profileResult, {
        outcome: "partial",
        message:
          "加密档案已保存，但运行档案未创建。请点击“关联运行档案”，选择刚保存的档案继续；无需重新导入。",
      });
    return;
  }
  finishCredentialWrite(operationId);
  if (!profileResult.data) {
    loginSaveStage.value = profileResult.error?.status === 0 ? "unknown" : "partial";
    message.value =
      profileResult.error?.status === 0
        ? "加密档案已保存，但运行档案的写入结果暂时无法确认。请关闭此窗口并刷新数据后核对；不要重新导入或直接重复关联。"
        : "加密档案已保存，但运行档案未创建。请关闭此窗口并刷新数据，再点击“关联运行档案”，选择刚保存的档案继续；无需重新导入。";
    return;
  }
  loginSaveStage.value = "idle";
  finishCloseEditor();
  await load();
  message.value = `${provider.name} 网页登录档案已加密保存；该来源完成解析验收后，采集任务才会使用此档案。`;
}
async function revoke() {
  if (writeBusy.value) return;
  const target = revokeTarget.value;
  if (!target) return;
  const generation = revokeGeneration,
    visit = pageVisit,
    label = "凭证资产撤销",
    isCurrent = () =>
      pageActive &&
      pageVisit === visit &&
      revokeGeneration === generation &&
      revokeTarget.value?.id === target.id;
  const operationId = beginOwnedWrite(label);
  if (operationId === null) return;
  const result = await writeOutcome<Asset>(
    `/platform/credential-assets/${target.id}/revoke`,
    {
      expected_version: target.version,
      reason: "平台安全管理员确认撤销",
    },
    isCurrent,
  );
  if (!isCurrent()) {
    await settleDetachedWrite(operationId, label, result);
    return;
  }
  finishCredentialWrite(operationId);
  if (result.data) {
    revokeGeneration += 1;
    revokeTarget.value = null;
    await load();
  }
}
function openRevoke(asset: Asset) {
  if (writeBusy.value) return;
  revokeGeneration += 1;
  revokeTarget.value = asset;
  message.value = "";
}
function closeRevoke() {
  if (writeBusy.value) return;
  revokeGeneration += 1;
  revokeTarget.value = null;
  message.value = "";
}
function openRequestedLogin() {
  const params = new URLSearchParams(location.search);
  if (params.get("mode") !== "login" || credentialWriteOperation.value || editor.value) return;
  const providerId = params.get("provider_id"),
    providerCode = params.get("provider_code");
  const provider = providers.value.find(
    (item) =>
      (!providerId || item.id === providerId) && (!providerCode || item.code === providerCode),
  );
  if (!provider || (!providerId && !providerCode)) {
    refreshNoticeTone.value = "danger";
    refreshNotice.value =
      "没有找到指定的采集来源，请返回采集来源页面重新选择；不会切换到其他来源。";
    return;
  }
  openLogin(provider);
}
onMounted(async () => {
  const existingWrite = credentialWriteOperation.value;
  if (existingWrite?.settlement && existingWrite.settlement.outcome !== "failure") {
    writeUiReady = true;
    await reconcileCredentialWrite();
    return;
  }
  await load();
  writeUiReady = true;
  await reconcileCredentialWrite();
  if (credentialWriteOperation.value) return;
  openRequestedLogin();
});
function suspendPage() {
  if (!pageActive) return;
  pageActive = false;
  pageVisit += 1;
  resumeRead = resumeRead || refreshing.value;
  readGeneration += 1;
  activeController?.abort();
  activeController = null;
  refreshing.value = false;
  editorGeneration += 1;
  revokeGeneration += 1;
  discardEditorReturnFocus();
  invalidateLoginMaterial();
  editor.value = null;
  selected.value = null;
  revokeTarget.value = null;
  assetForm.value = "";
  loginSaveStage.value = "idle";
  message.value = "";
}
onDeactivated(suspendPage);
onBeforeUnmount(suspendPage);
onActivated(() => {
  pageActive = true;
  if (credentialWriteOperation.value) {
    resumeRead = false;
    void reconcileCredentialWrite();
    return;
  }
  if (!resumeRead) {
    if (pageVisit > 0) openRequestedLogin();
    return;
  }
  resumeRead = false;
  void load().then(() => {
    if (pageActive) openRequestedLogin();
  });
});
</script>
<template>
  <section data-scoutops-cookie-context="v1" class="credential-center" :aria-busy="refreshing">
    <header>
      <div>
        <p v-if="!simplified">平台安全资料库</p>
        <h2>{{ simplified ? "Cookie 与登录" : "凭证与浏览器档案" }}</h2>
      </div>
      <div class="credential-header-actions">
        <div class="credential-refresh-meta">
          <small>最近读取 {{ lastUpdatedLabel }}</small>
          <button type="button" :disabled="refreshing || writeBusy" @click="load">
            {{ refreshing ? "刷新中…" : "刷新数据" }}
          </button>
        </div>
        <div v-if="!simplified" class="credential-primary-actions">
          <a
            class="helper-download"
            href="/browser-helper/scoutops-browser-helper.zip"
            download="scoutops-browser-helper.zip"
            >下载浏览器助手</a
          ><button type="button" :disabled="writeBusy" @click="openLogin()">配置网页登录</button
          ><button type="button" :disabled="writeBusy" @click="openProfile">关联运行档案</button
          ><button type="button" class="primary" :disabled="writeBusy" @click="openAsset">
            新建凭证资产
          </button>
        </div>
      </div>
    </header>
    <p
      v-if="pendingWriteNotice"
      class="credential-refresh-notice"
      data-tone="info"
      role="status"
      aria-live="polite"
    >
      {{ pendingWriteNotice }}
    </p>
    <p
      v-if="refreshNotice"
      class="credential-refresh-notice"
      :data-tone="refreshNoticeTone"
      role="status"
      aria-live="polite"
    >
      {{ refreshNotice }} <code v-if="refreshNoticeRequestId">{{ refreshNoticeRequestId }}</code>
    </p>
    <UiStatePanel
      v-if="state !== 'ready' && state !== 'empty'"
      :kind="state"
      :request-id="readFailureRequestId"
      :hide-secondary="true"
      @primary="load"
    />
    <section v-else>
      <div v-if="!simplified" class="credential-metrics">
        <article>
          <small>可用加密资料</small
          ><strong>{{ assets.filter((x) => x.status === "active").length }}</strong
          ><span>高强度加密保存</span>
        </article>
        <article>
          <small>网页采集档案</small><strong>{{ profiles.length }}</strong
          ><span>授权任务才可临时解密</span>
        </article>
        <article>
          <small>明文回显</small><strong>0</strong><span>页面无法读取原始密码或登录状态</span>
        </article>
      </div>
      <button
        v-if="providers.some((p) => p.code === 'amazon_product')"
        type="button"
        :disabled="writeBusy"
        @click="openAmazonLogin"
      >
        配置 Amazon 登录 Cookie
      </button>
      <AmazonCookieSessionControl
        :api-base-url="apiBaseUrl"
        :assets="assets"
        :busy="writeBusy"
        @changed="load"
      />
      <section v-if="simplified && !visibleAssets.length" class="credential-empty">
        <h3>Amazon 尚未保存登录 Cookie</h3>
        <p>
          点击“配置 Amazon 登录 Cookie”导入；保存回执只代表已保存，还需要在上方“Amazon
          采集会话”中选择并确认绑定。
        </p>
      </section>
      <section v-if="!simplified && !assets.length" class="credential-empty">
        <h3>还没有平台凭证资产</h3>
        <p>
          如果来源需要网页登录，点击“配置网页登录”并导入已登录的浏览器档案；普通接口密钥或账号资料也可以单独加密保存。
        </p>
        <button type="button" :disabled="writeBusy" @click="openAsset">创建第一个凭证</button>
      </section>
      <div v-else class="credential-grid">
        <article v-for="asset in visibleAssets" :key="asset.id" :data-status="asset.status">
          <header>
            <span aria-hidden="true">{{ asset.kind === "browser_profile" ? "▣" : "⌘" }}</span>
            <div>
              <small>{{ kindText(asset.kind) }} · {{ providerName(asset.provider_id) }}</small>
              <h3>{{ asset.name }}</h3>
            </div>
            <b>{{ statusText(asset.status) }}</b>
          </header>
          <dl>
            <div v-if="!simplified">
              <dt>指纹</dt>
              <dd>
                <code>{{ asset.fingerprint }}</code>
              </dd>
            </div>
            <div v-if="!simplified">
              <dt>密钥版本</dt>
              <dd>{{ asset.key_version }}</dd>
            </div>
            <div v-if="!simplified">
              <dt>资产版本</dt>
              <dd>v{{ asset.version }}</dd>
            </div>
            <div>
              <dt>最近轮换</dt>
              <dd>
                {{ asset.rotated_at ? asset.rotated_at.slice(0, 10) : "尚未轮换" }}
              </dd>
            </div>
            <div>
              <dt>登录有效期</dt>
              <dd>
                {{
                  asset.expires_at
                    ? new Date(asset.expires_at) <= new Date()
                      ? "已失效"
                      : new Date(asset.expires_at).toLocaleString("zh-CN", {
                          hour12: false,
                        })
                    : "未设置检测期限"
                }}
              </dd>
            </div>
          </dl>
          <footer>
            <button
              type="button"
              :disabled="writeBusy || asset.status === 'revoked'"
              @click="openRotate(asset)"
            >
              {{ simplified ? "更新 Amazon Cookie" : "更新资料" }}</button
            ><button
              type="button"
              class="danger"
              :disabled="writeBusy || asset.status === 'revoked'"
              @click="openRevoke(asset)"
            >
              撤销
            </button>
          </footer>
        </article>
      </div>
      <section v-if="!simplified" class="profile-list">
        <header>
          <div>
            <p>网页采集运行设置</p>
            <h3>已关联的浏览器档案</h3>
          </div>
        </header>
        <article v-for="profile in profiles" :key="profile.id">
          <strong>{{ profile.name }}</strong>
          <span
            >{{ providerName(profile.provider_id) }} ·
            {{ assetName(profile.credential_asset_id) }}</span
          >
          <span>语言：{{ profile.locale }} · 时区：{{ profile.timezone }}</span>
          <b>{{ statusText(profile.status) }} · v{{ profile.version }}</b>
        </article>
        <p v-if="!profiles.length">暂无浏览器档案。</p>
      </section>
      <section v-if="!simplified" class="credential-compatibility">
        <header>
          <div>
            <p>登录采集准入</p>
            <h3>账号与来源兼容矩阵</h3>
          </div>
        </header>
        <ResponsiveDataView
          v-if="compatibilityRows.length"
          :rows="compatibilityRows"
          :row-key="(row) => row.provider.id"
          title="账号与来源兼容矩阵"
          :detail-title="(row) => row.provider.name"
        >
          <template #desktop>
            <table>
              <thead>
                <tr>
                  <th>来源</th>
                  <th>已绑定登录资料</th>
                  <th>运行档案</th>
                  <th>兼容状态</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in compatibilityRows" :key="row.provider.id">
                  <td>
                    <strong>{{ row.provider.name }}</strong
                    ><small>{{ row.provider.code }}</small>
                  </td>
                  <td>
                    {{
                      row.assets.length
                        ? row.assets.map((asset) => asset.name).join("、")
                        : "未配置"
                    }}
                  </td>
                  <td>
                    {{
                      row.profiles.length
                        ? row.profiles.map((profile) => profile.name).join("、")
                        : "未关联"
                    }}
                  </td>
                  <td>
                    <b :data-ready="row.ready">{{ row.status }}</b>
                  </td>
                </tr>
              </tbody>
            </table>
          </template>
          <template #summary="{ row }">
            <strong>{{ row.provider.name }}</strong>
            <small>{{ row.status }}</small>
          </template>
          <template #detail="{ row }">
            <dl>
              <div>
                <dt>兼容状态</dt>
                <dd>
                  <b :data-ready="row.ready">{{ row.status }}</b>
                </dd>
              </div>
              <div>
                <dt>已绑定登录资料</dt>
                <dd>
                  {{
                    row.assets.length ? row.assets.map((asset) => asset.name).join("、") : "未配置"
                  }}
                </dd>
              </div>
              <div>
                <dt>运行档案</dt>
                <dd>
                  {{
                    row.profiles.length
                      ? row.profiles.map((profile) => profile.name).join("、")
                      : "未关联"
                  }}
                </dd>
              </div>
            </dl>
            <details>
              <summary>技术详情</summary>
              <code>{{ row.provider.code }}</code>
            </details>
          </template>
        </ResponsiveDataView>
        <p v-else>暂无需要网页登录的来源。</p>
      </section>
    </section>
    <Teleport to="body">
      <dialog
        v-if="editor"
        ref="editorDialog"
        class="credential-editor-backdrop"
        :aria-labelledby="
          editor === 'login'
            ? 'credential-login-editor-title'
            : editor === 'profile'
              ? 'credential-profile-editor-title'
              : 'credential-asset-editor-title'
        "
        @cancel="handleEditorCancel"
        @mousedown.self.prevent="closeEditor"
      >
        <form
          v-if="editor === 'asset' || editor === 'rotate'"
          ref="editorPanel"
          class="credential-editor"
          @invalid.capture="captureNativeFieldError"
          @keydown.tab="trapEditorFocus"
          @submit.prevent="saveAsset"
        >
          <header>
            <div>
              <p>
                {{ editor === "rotate" ? "更新加密资料" : "新建加密资料" }}
              </p>
              <h3 id="credential-asset-editor-title">
                {{ editor === "rotate" ? `轮换 ${selected?.name}` : "创建凭证资产" }}
              </h3>
            </div>
            <button
              type="button"
              aria-label="关闭凭证编辑"
              title="关闭凭证编辑"
              :disabled="writeBusy"
              @click="closeEditor"
            >
              ×
            </button>
          </header>
          <div class="credential-fields">
            <label v-if="editor === 'asset'"
              ><span :id="nativeFieldLabelId('asset.provider')">所属来源</span
              ><select
                v-model="assetForm.provider_id"
                required
                data-field-error="asset.provider"
                :aria-labelledby="nativeFieldLabelId('asset.provider')"
                :aria-describedby="nativeFieldDescribedBy('asset.provider')"
                :aria-invalid="nativeFieldErrors['asset.provider'] ? 'true' : undefined"
                @change="updateNativeFieldError('asset.provider', $event)"
              >
                <option value="" disabled>选择来源</option>
                <option v-for="p in providers" :key="p.id" :value="p.id">
                  {{ p.name }}
                </option></select
              ><small
                v-if="nativeFieldErrors['asset.provider']"
                :id="nativeFieldErrorId('asset.provider')"
                class="credential-field-error"
                >{{ nativeFieldErrors["asset.provider"] }}</small
              ></label
            ><label v-if="editor === 'asset'"
              ><span :id="nativeFieldLabelId('asset.name')">名称</span
              ><input
                v-model="assetForm.name"
                required
                data-field-error="asset.name"
                :aria-labelledby="nativeFieldLabelId('asset.name')"
                :aria-describedby="nativeFieldDescribedBy('asset.name')"
                :aria-invalid="nativeFieldErrors['asset.name'] ? 'true' : undefined"
                @input="updateNativeFieldError('asset.name', $event)"
              /><small
                v-if="nativeFieldErrors['asset.name']"
                :id="nativeFieldErrorId('asset.name')"
                class="credential-field-error"
                >{{ nativeFieldErrors["asset.name"] }}</small
              ></label
            ><label v-if="editor === 'asset'"
              >类型<select v-model="assetForm.kind">
                <option
                  v-for="v in [
                    'api_key',
                    'account_secret',
                    'cookie_bundle',
                    'private_key',
                    'browser_profile',
                  ]"
                  :key="v"
                  :value="v"
                >
                  {{ kindText(v) }}
                </option>
              </select></label
            ><label
              >内容格式<select v-model="assetForm.encoding">
                <option value="utf8">文字</option>
                <option value="base64">文件编码</option>
              </select></label
            ><label class="secret"
              ><span :id="nativeFieldLabelId('asset.value')">需要加密保存的内容</span
              ><input
                v-model="assetForm.value"
                type="password"
                required
                autocomplete="new-password"
                data-field-error="asset.value"
                :aria-labelledby="nativeFieldLabelId('asset.value')"
                :aria-describedby="
                  nativeFieldDescribedBy('asset.value', nativeFieldHelperId('asset.value'))
                "
                :aria-invalid="nativeFieldErrors['asset.value'] ? 'true' : undefined"
                @input="updateNativeFieldError('asset.value', $event)"
              /><small :id="nativeFieldHelperId('asset.value')">保存后不再显示，请妥善保管。</small
              ><small
                v-if="nativeFieldErrors['asset.value']"
                :id="nativeFieldErrorId('asset.value')"
                class="credential-field-error"
                >{{ nativeFieldErrors["asset.value"] }}</small
              ></label
            ><label
              >到期时间（可选）<input v-model="assetForm.expires_at" type="datetime-local"
            /></label>
          </div>
          <p v-if="message" role="status">
            {{ message }} <code v-if="requestId">{{ requestId }}</code>
          </p>
          <footer>
            <button type="button" class="secondary" :disabled="writeBusy" @click="closeEditor">
              取消
            </button>
            <button type="submit" :disabled="writeBusy || !assetForm.value">
              {{ saving ? "加密写入中…" : editor === "rotate" ? "确认轮换" : "加密保存" }}
            </button>
          </footer>
        </form>
        <form
          v-if="editor === 'profile'"
          ref="editorPanel"
          class="credential-editor"
          @invalid.capture="captureNativeFieldError"
          @keydown.tab="trapEditorFocus"
          @submit.prevent="saveProfile"
        >
          <header>
            <div>
              <p>关联网页采集档案</p>
              <h3 id="credential-profile-editor-title">创建浏览器档案引用</h3>
            </div>
            <button
              type="button"
              aria-label="关闭浏览器档案编辑"
              title="关闭浏览器档案编辑"
              :disabled="writeBusy"
              @click="closeEditor"
            >
              ×
            </button>
          </header>
          <div class="credential-fields">
            <label
              ><span :id="nativeFieldLabelId('profile.asset')">网页登录档案</span
              ><select
                v-model="profileForm.credential_asset_id"
                required
                data-field-error="profile.asset"
                :aria-labelledby="nativeFieldLabelId('profile.asset')"
                :aria-describedby="nativeFieldDescribedBy('profile.asset')"
                :aria-invalid="nativeFieldErrors['profile.asset'] ? 'true' : undefined"
                @change="
                  profileForm.provider_id =
                    browserAssets.find((x) => x.id === profileForm.credential_asset_id)
                      ?.provider_id ?? '';
                  updateNativeFieldError('profile.asset', $event);
                "
              >
                <option value="" disabled>选择加密档案</option>
                <option v-for="a in browserAssets" :key="a.id" :value="a.id">
                  {{ a.name }}
                </option></select
              ><small
                v-if="nativeFieldErrors['profile.asset']"
                :id="nativeFieldErrorId('profile.asset')"
                class="credential-field-error"
                >{{ nativeFieldErrors["profile.asset"] }}</small
              ></label
            ><label
              ><span :id="nativeFieldLabelId('profile.code')">内部标识</span
              ><input
                v-model="profileForm.code"
                required
                pattern="[a-z0-9_]{2,80}"
                data-field-error="profile.code"
                :aria-labelledby="nativeFieldLabelId('profile.code')"
                :aria-describedby="nativeFieldDescribedBy('profile.code')"
                :aria-invalid="nativeFieldErrors['profile.code'] ? 'true' : undefined"
                @input="updateNativeFieldError('profile.code', $event)"
              /><small
                v-if="nativeFieldErrors['profile.code']"
                :id="nativeFieldErrorId('profile.code')"
                class="credential-field-error"
                >{{ nativeFieldErrors["profile.code"] }}</small
              ></label
            ><label
              ><span :id="nativeFieldLabelId('profile.name')">名称</span
              ><input
                v-model="profileForm.name"
                required
                data-field-error="profile.name"
                :aria-labelledby="nativeFieldLabelId('profile.name')"
                :aria-describedby="nativeFieldDescribedBy('profile.name')"
                :aria-invalid="nativeFieldErrors['profile.name'] ? 'true' : undefined"
                @input="updateNativeFieldError('profile.name', $event)"
              /><small
                v-if="nativeFieldErrors['profile.name']"
                :id="nativeFieldErrorId('profile.name')"
                class="credential-field-error"
                >{{ nativeFieldErrors["profile.name"] }}</small
              ></label
            ><label
              ><span :id="nativeFieldLabelId('profile.locale')">页面语言</span
              ><input
                v-model="profileForm.locale"
                required
                data-field-error="profile.locale"
                :aria-labelledby="nativeFieldLabelId('profile.locale')"
                :aria-describedby="nativeFieldDescribedBy('profile.locale')"
                :aria-invalid="nativeFieldErrors['profile.locale'] ? 'true' : undefined"
                @input="updateNativeFieldError('profile.locale', $event)"
              /><small
                v-if="nativeFieldErrors['profile.locale']"
                :id="nativeFieldErrorId('profile.locale')"
                class="credential-field-error"
                >{{ nativeFieldErrors["profile.locale"] }}</small
              ></label
            ><label
              ><span :id="nativeFieldLabelId('profile.timezone')">所在时区</span
              ><input
                v-model="profileForm.timezone"
                required
                data-field-error="profile.timezone"
                :aria-labelledby="nativeFieldLabelId('profile.timezone')"
                :aria-describedby="nativeFieldDescribedBy('profile.timezone')"
                :aria-invalid="nativeFieldErrors['profile.timezone'] ? 'true' : undefined"
                @input="updateNativeFieldError('profile.timezone', $event)"
              /><small
                v-if="nativeFieldErrors['profile.timezone']"
                :id="nativeFieldErrorId('profile.timezone')"
                class="credential-field-error"
                >{{ nativeFieldErrors["profile.timezone"] }}</small
              ></label
            ><label
              >状态<select v-model="profileForm.status">
                <option value="disabled">先停用</option>
                <option value="active">立即启用</option>
              </select></label
            >
          </div>
          <p v-if="!browserAssets.length">需要先导入一个可用的网页登录档案。</p>
          <p v-if="message" role="status">
            {{ message }} <code v-if="requestId">{{ requestId }}</code>
          </p>
          <footer>
            <button type="button" class="secondary" :disabled="writeBusy" @click="closeEditor">
              取消
            </button>
            <button type="submit" :disabled="writeBusy || !browserAssets.length">
              保存档案引用
            </button>
          </footer>
        </form>
        <form
          v-if="editor === 'login'"
          ref="editorPanel"
          class="credential-editor login-editor"
          :data-scoutops-cookie-target="
            loginMode === 'browser' ? loginProvider?.target_url : undefined
          "
          :aria-busy="writeBusy || loginMaterialBusy"
          @keydown.tab="trapEditorFocus"
          @submit.prevent="saveLogin"
        >
          <header>
            <div>
              <p>登录 Cookie 与浏览器档案</p>
              <h3 id="credential-login-editor-title">配置网页登录</h3>
            </div>
            <button
              type="button"
              aria-label="关闭网页登录档案导入"
              :disabled="writeBusy"
              @click="closeEditor()"
            >
              ×
            </button>
          </header>
          <div class="login-material-scroll">
            <div class="credential-fields">
              <label
                >需要登录的来源<select
                  v-model="loginProvider"
                  required
                  :disabled="loginControlsLocked"
                  @change="resetLoginMaterialContext"
                >
                  <option :value="null" disabled>请选择</option>
                  <option v-for="item in loginImportProviders" :key="item.id" :value="item">
                    {{ item.name }}
                  </option>
                </select></label
              ><label
                >导入方式<select
                  v-model="loginMode"
                  :disabled="loginControlsLocked"
                  @change="resetLoginMaterialContext"
                >
                  <option value="cookie_file">上传 Cookie 文件</option>
                  <option value="browser">从当前浏览器读取</option>
                  <option value="archive" :disabled="loginIsAmazon">完整浏览器档案</option>
                </select></label
              ><label v-if="loginMode !== 'browser'" class="archive-picker"
                >{{ loginMode === "archive" ? "浏览器登录档案" : "Cookie 文件"
                }}<input
                  type="file"
                  :accept="
                    loginMode === 'archive'
                      ? '.gz,application/gzip'
                      : '.json,.txt,.cookies,application/json,text/plain'
                  "
                  required
                  :disabled="loginControlsLocked"
                  @change="chooseLoginArchive"
                /><small>{{
                  loginFileName ||
                  (loginMode === "archive"
                    ? "请选择 .tar.gz 文件"
                    : "请选择 Cookie JSON 或 cookies.txt")
                }}</small></label
              >
            </div>
            <aside v-if="loginProvider" class="login-provider-status">
              <div class="login-source-summary">
                <strong>{{ loginProvider.name }}</strong>
                <span v-if="loginIsAmazon">Cookie 保存后仍需在 Amazon 采集会话中明确绑定</span>
                <span v-else-if="loginNeedsAuthentication">该来源需要登录状态</span>
                <span v-else>该来源是公开页面，可不登录直接测试</span>
              </div>
              <div class="login-source-actions">
                <button type="button" :disabled="loginControlsLocked" @click="openLoginPage">
                  打开{{ loginNeedsAuthentication ? "登录" : "来源" }}页面 ↗
                </button>
                <button
                  v-if="loginMode === 'browser'"
                  type="button"
                  :disabled="loginControlsLocked"
                  @click="acquireBrowserCookies"
                >
                  {{ loginMaterialBusy ? "读取中…" : "从当前浏览器读取 Cookie" }}
                </button>
              </div>
            </aside>
            <section
              v-if="loginProvider && loginMode === 'browser'"
              class="browser-helper-setup"
              aria-label="浏览器助手连接"
            >
              <div class="browser-helper-heading">
                <strong>浏览器助手</strong>
                <a
                  href="/browser-helper/scoutops-browser-helper.zip"
                  download="scoutops-browser-helper.zip"
                  >下载浏览器助手 1.0.5</a
                >
              </div>
              <p>打开助手即可核对当前所选来源；授权不会读取 Cookie，读取后也不会自动保存。</p>
              <details>
                <summary>安装与来源授权帮助</summary>
                <ol>
                  <li>
                    下载并解压助手，在 Chrome 扩展管理中加载含 manifest.json
                    的目录；已有助手则更新后刷新本平台页面。
                  </li>
                  <li>保持此弹窗打开，在助手窗口核对来源后确认授权；无需先尝试读取 Cookie。</li>
                  <li>
                    授权后回此弹窗点击读取，再确认加密保存；Amazon 保存后仍需显式绑定采集会话。
                  </li>
                </ol>
              </details>
            </section>
            <p
              v-if="message"
              role="status"
              :data-tone="
                saving || loginMaterialBusy
                  ? 'pending'
                  : loginPayload && loginSaveStage === 'idle'
                    ? 'ready'
                    : 'warning'
              "
            >
              {{ message }}
            </p>
            <details class="login-guide">
              <summary>支持格式与安全说明</summary>
              <p>
                支持 Cookie JSON、Playwright storageState JSON 和 Netscape
                cookies.txt；完整浏览器档案使用 .tar.gz，Amazon 仅接受 Cookie。
              </p>
              <p>
                只读取所选来源，不回显
                Cookie；取消或保存后清除页面材料。公开页面可使用原匿名会话，不会自动切换。
              </p>
            </details>
          </div>
          <footer>
            <button type="button" :disabled="writeBusy" @click="closeEditor()">取消</button
            ><button
              :disabled="
                writeBusy ||
                loginMaterialBusy ||
                loginSaveStage === 'partial' ||
                loginSaveStage === 'unknown' ||
                !loginProvider ||
                !loginPayload
              "
            >
              {{
                saving && loginSaveStage === "asset"
                  ? "正在保存凭证资产…"
                  : saving && loginSaveStage === "profile"
                    ? "正在创建运行档案…"
                    : loginIsAmazon
                      ? "加密保存 Amazon Cookie"
                      : "加密保存并启用"
              }}
            </button>
          </footer>
        </form>
      </dialog>
    </Teleport>
    <ConfirmDialog
      :open="Boolean(revokeTarget)"
      title="确认撤销凭证资产？"
      :description="`${revokeTarget?.name ?? ''} 撤销后不能轮换或用于新档案。`"
      impact="只撤销当前平台资产；不会删除历史密文与审计。后续任务必须改用其他已授权凭证。"
      confirm-label="撤销资产"
      busy-label="正在撤销…"
      :busy="writeBusy"
      :status-message="message"
      :status-request-id="requestId"
      destructive
      confirmation-text="确认撤销"
      @cancel="closeRevoke"
      @confirm="revoke"
    />
  </section>
</template>
