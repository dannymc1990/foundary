// Images the human attaches to a ticket (feedback, comments, "this is what I see").
//
// Files live in .foundary/images/<ticket>/; the ticket lists them in `images`
// ({ file, name, at }), which is what links them. Unlinking takes the entry off the ticket and
// deletes the file, so a ticket never points at an image that isn't there and no file is left
// that no ticket points at. Workers get the absolute paths in their prompt and can open them.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { save } from "./queue";
import { stateDir } from "./util";

export const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const imagesDir = (ticket) => join(stateDir(), "images", ticket);
export const imagePath = (ticket, file) => join(imagesDir(ticket), file);

/** A file name we wrote ourselves: stamp, counter, slug, known extension. Nothing with a path in it. */
export const isImageFile = (file) => /^[\w.-]+\.(png|jpe?g|gif|webp)$/i.test(file ?? "") && !file.includes("..");

const slug = (name) =>
  String(name ?? "")
    .replace(/\.[^.]*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "image";

/**
 * Save one image and link it to the ticket. `data` is a data: URL or bare base64.
 * Throws an Error with a human message for anything that isn't a small png/jpeg/gif/webp.
 */
export function attachImage(t, { name, data }) {
  const m = /^data:(image\/[\w.+-]+);base64,(.*)$/s.exec(String(data ?? ""));
  const b64 = m ? m[2] : String(data ?? "");
  const bytes = Buffer.from(b64, "base64");
  if (!bytes.length) throw new Error("the image is empty");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`the image is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  const ext = sniff(bytes);
  if (!ext) throw new Error("only PNG, JPEG, GIF and WebP images can be attached");
  const dir = imagesDir(t.id);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
  let n = existsSync(dir) ? readdirSync(dir).length : 0;
  let file;
  do file = `${stamp}-${++n}-${slug(name)}.${ext}`;
  while (existsSync(join(dir, file)));
  writeFileSync(join(dir, file), bytes);
  const entry = { file, name: String(name ?? "").slice(0, 200) || file, at: new Date().toISOString() };
  t.images = [...(t.images ?? []), entry];
  save(t);
  return entry;
}

/** Take an image off the ticket and delete its file. Returns false if the ticket didn't link it. */
export function unlinkImage(t, file) {
  const had = (t.images ?? []).some((i) => i.file === file);
  if (!had) return false;
  t.images = t.images.filter((i) => i.file !== file);
  if (!t.images.length) delete t.images;
  save(t);
  if (isImageFile(file)) rmSync(imagePath(t.id, file), { force: true });
  return true;
}

/** Linked images whose file still exists, oldest first. */
export const linkedImages = (t) => (t.images ?? []).filter((i) => isImageFile(i.file) && existsSync(imagePath(t.id, i.file)));

/** For the worker prompt: one line per image, with the absolute path it can open. */
export function imagesForPrompt(t) {
  const imgs = linkedImages(t);
  if (!imgs.length) return "";
  return `\n## Images from the human\nOpen these (Read tool) before starting: they show what the notes describe.\n${imgs.map((i) => `- ${imagePath(t.id, i.file)}${i.name && i.name !== i.file ? ` (${i.name})` : ""}`).join("\n")}`;
}

function sniff(b) {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.slice(0, 4).toString("ascii") === "GIF8") return "gif";
  if (b.slice(0, 4).toString("ascii") === "RIFF" && b.slice(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}
