// The check behind the dashboard's "Launch app" button (lib/apprunning.js). Run with: bun test ./test/apprunning.test.js
import { expect, test } from "bun:test";
import { createServer } from "node:net";

import { appAddress, appRunning } from "../lib/apprunning";

const listen = (host) =>
  new Promise((ok, fail) => {
    const s = createServer((c) => c.destroy());
    s.once("error", fail);
    s.listen(0, host, () => ok(s));
  });
const close = (s) => new Promise((ok) => s.close(ok));

test("[spec] the app counts as running only while something listens at its URL", async () => {
  const s = await listen("127.0.0.1");
  const url = `http://localhost:${s.address().port}/`;
  expect(await appRunning(url)).toBe(true);
  await close(s);
  expect(await appRunning(url)).toBe(false);
});

test("[spec] a dev server that listens on IPv6 localhost only is found", async () => {
  let s;
  try {
    s = await listen("::1");
  } catch {
    return; // no IPv6 on this machine
  }
  expect(await appRunning(`http://localhost:${s.address().port}/`)).toBe(true);
  await close(s);
});

test("a URL that is not http is never running", async () => {
  for (const url of [null, "", "nonsense", "file:///c:/app.html"]) expect(await appRunning(url)).toBe(false);
});

test("the port comes from the URL, else from its scheme", () => {
  expect(appAddress("https://example.test/x")).toEqual({ host: "example.test", port: 443 });
  expect(appAddress("http://[::1]:5173")).toEqual({ host: "::1", port: 5173 });
});
