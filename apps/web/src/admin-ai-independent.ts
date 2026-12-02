import { createApp } from "vue";
import AdminAiPortal from "./components/AdminAiPortal.vue";
const root = document.getElementById("scoutops-admin-ai-root");
if (root)
  createApp(AdminAiPortal, {
    mode: root.dataset.mode === "launcher" ? "launcher" : "page",
    pageHref: root.dataset.pageHref ?? "",
  }).mount(root);
