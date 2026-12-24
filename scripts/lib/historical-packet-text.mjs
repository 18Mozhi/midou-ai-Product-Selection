import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync as nativeSync } from "node:fs";
import { readFile as nativeRead } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const cache = new Map();
const text = (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
export function verifiedPacketTextBytes(actual, committed, expected) {
  assert.equal(hash(committed), expected, "historical Git packet hash drift");
  assert.equal(
    text(actual).replaceAll("\r\n", "\n"),
    text(committed).replaceAll("\r\n", "\n"),
    "working packet differs from Git beyond Windows line endings",
  );
  return Buffer.from(committed);
}
function packetBytes(file, bytes) {
  const absolute = resolve(file instanceof URL ? fileURLToPath(file) : file);
  const name = relative(root, absolute).replaceAll("\\", "/");
  if (
    !/^(?:output\/playwright\/|design-plans\/ui-phase-2-2026-09-07\/design\/)/.test(name) ||
    !/\/(?:evidence|manifest)\.json$/.test(name)
  )
    return bytes;
  assert.ok(!name.split("/").includes(".."));
  if (!cache.has(name)) {
    const tracked = execFileSync("git", ["ls-tree", "--name-only", "HEAD", "--", name], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    // Untracked historical fixture inputs keep their original bytes and their caller's
    // existing hash gate. Never guess a revision or normalize an unproven packet.
    cache.set(
      name,
      tracked
        ? execFileSync("git", ["show", `HEAD:${name}`], {
            cwd: root,
            maxBuffer: 16 * 1024 * 1024,
          })
        : null,
    );
  }
  const committed = cache.get(name);
  if (!committed) return bytes;
  return verifiedPacketTextBytes(bytes, committed, hash(committed));
}
export function readPacketFileSync(file, encoding) {
  const bytes = packetBytes(file, nativeSync(file));
  return encoding ? bytes.toString(encoding) : bytes;
}
export async function readPacketFile(file, encoding) {
  const bytes = packetBytes(file, await nativeRead(file));
  return encoding ? bytes.toString(encoding) : bytes;
}
