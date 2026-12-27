// Images attached to tickets (lib/images.js): saved under the state dir, linked from the ticket, unlinked cleanly.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = mkdtempSync(join(tmpdir(), "factory-images-"));
mkdirSync(join(state, "tickets"), { recursive: true });
process.env.FACTORY_STATE = state;
const { attachImage, imagePath, imagesForPrompt, linkedImages, unlinkImage } = await import("../lib/images");
afterAll(() => rmSync(state, { recursive: true, force: true }));

const PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString("base64")}`;
const ticket = () => ({ id: "t-9", title: "x", status: "open", history: [] });

test("an attached image is saved in the state dir and linked from the ticket", () => {
  const t = ticket();
  const img = attachImage(t, { name: "Broken menu.png", data: PNG });
  expect(t.images).toEqual([img]);
  expect(img.file).toMatch(/broken-menu\.png$/);
  expect(existsSync(imagePath("t-9", img.file))).toBe(true);
  expect(imagePath("t-9", img.file).startsWith(state)).toBe(true);
  expect(imagesForPrompt(t)).toContain(imagePath("t-9", img.file));
});

test("unlinking takes the image off the ticket and deletes its file", () => {
  const t = ticket();
  const a = attachImage(t, { name: "a.png", data: PNG });
  const b = attachImage(t, { name: "b.png", data: PNG });
  expect(unlinkImage(t, a.file)).toBe(true);
  expect(t.images.map((i) => i.file)).toEqual([b.file]);
  expect(existsSync(imagePath("t-9", a.file))).toBe(false);
  expect(linkedImages(t).map((i) => i.file)).toEqual([b.file]);
  expect(unlinkImage(t, a.file)).toBe(false); // not linked any more
  unlinkImage(t, b.file);
  expect(t.images).toBeUndefined();
  expect(imagesForPrompt(t)).toBe("");
});

test("anything that isn't a PNG, JPEG, GIF or WebP is refused", () => {
  expect(() => attachImage(ticket(), { name: "x.png", data: `data:image/png;base64,${Buffer.from("<svg/>").toString("base64")}` })).toThrow(/only PNG/);
  expect(() => attachImage(ticket(), { name: "x.png", data: "" })).toThrow(/empty/);
});
