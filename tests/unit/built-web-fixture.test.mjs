import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtWebFixtureDirectory, startBuiltWebFixture } from "../helpers/built-web-fixture.mjs";

test("built page prerequisite fails before launching a browser and accepts an explicit build", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scoutops-built-web-fixture-"));
  try {
    await assert.rejects(builtWebFixtureDirectory(directory), /built_web_fixture_missing/);
    await writeFile(join(directory, "index.html"), '<div id="app"></div>');
    assert.equal(await builtWebFixtureDirectory(directory), directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("browser startup failure still closes the already-listening fixture server", async () => {
  let cleanup;
  const server = createServer();
  await assert.rejects(
    startBuiltWebFixture(
      {
        after: (fn) => {
          cleanup = fn;
        },
      },
      server,
      async () => {
        throw new Error("fixture_browser_launch_failed");
      },
    ),
    /fixture_browser_launch_failed/,
  );
  assert.equal(server.listening, true);
  await cleanup();
  assert.equal(server.listening, false);
});

test("cleanup closes the browser first and also closes the server if browser close fails", async () => {
  let cleanup;
  const server = createServer();
  const events = [];
  const { base } = await startBuiltWebFixture(
    {
      after: (fn) => {
        cleanup = fn;
      },
    },
    server,
    async () => ({
      async close() {
        events.push("browser");
        throw new Error("fixture_browser_close_failed");
      },
    }),
  );
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  server.on("close", () => events.push("server"));
  await assert.rejects(cleanup(), /fixture_browser_close_failed/);
  assert.equal(server.listening, false);
  assert.deepEqual(events, ["browser", "server"]);
});
