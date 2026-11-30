/** Reserved runtime identities remain usable, but are not everyday human accounts. */
const systemEmails = new Set([
  "crawler-service@internal.invalid",
  "automatic-source-service@internal.invalid",
]);

export function directoryUsers<T extends { email: string; status: string }>(
  users: T[],
  status: string,
  query: string,
): T[] {
  const exactQuery = query.trim().toLowerCase();
  return users.filter((user) => {
    const email = user.email.trim().toLowerCase();
    if (systemEmails.has(email) && exactQuery !== email) return false;
    return status === "all" || user.status === (status || "active");
  });
}

export function nextUserLoginStatus(status: string): "active" | "disabled" {
  return status === "disabled" ? "active" : "disabled";
}
