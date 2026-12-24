import { access } from "node:fs/promises";
import { resolve } from "node:path";

export async function builtWebFixtureDirectory(override) {
  const directory = resolve(override || "apps/web/dist");
  try {
    await access(resolve(directory, "index.html"));
  } catch (cause) {
    throw new Error("built_web_fixture_missing: run npm run build:web before browser tests", {
      cause,
    });
  }
  return directory;
}

export async function startBuiltWebFixture(t, server, launchBrowser) {
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      server.closeAllConnections();
      await new Promise((done, reject) => {
        server.close((error) => {
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
          else done();
        });
      });
    }
  });
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      done();
    });
  });
  browser = await launchBrowser();
  return { browser, base: `http://127.0.0.1:${server.address().port}` };
}
