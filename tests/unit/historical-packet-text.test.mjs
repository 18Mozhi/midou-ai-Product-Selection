import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifiedPacketTextBytes } from "../../scripts/lib/historical-packet-text.mjs";
const committed = Buffer.from('{"capture":"original"}\n');
const expected = createHash("sha256").update(committed).digest("hex");
test("historical packet readers return exact Git bytes after proving CRLF-only checkout conversion", () => {
  for (const bytes of [committed, Buffer.from('{"capture":"original"}\r\n')])
    assert.deepEqual(verifiedPacketTextBytes(bytes, committed, expected), committed);
});
test("packet proof rejects altered JSON, added spaces, lone CR, invalid UTF-8 and changed Git hash", () => {
  for (const bytes of [
    Buffer.from('{"capture":"changed"}\n'),
    Buffer.from('{ "capture":"original"}\n'),
    Buffer.from('{"capture":"original"}\r'),
    Buffer.from([0xff]),
  ])
    assert.throws(() => verifiedPacketTextBytes(bytes, committed, expected));
  assert.throws(() => verifiedPacketTextBytes(committed, committed, "0".repeat(64)));
});
