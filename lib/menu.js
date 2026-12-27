// Prompts for the terminal: a menu and a text field. Both resolve to { value } or to one of the actions below.
import { wrap } from "./properties";

/** What a person can do instead of answering. */
export const CANCEL = "cancel"; // Esc, Ctrl-C
export const BACK = "back"; // Shift+Tab
export const REST = "rest"; // Ctrl-D: keep the default here and in everything after

const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s) => `\x1b[36m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;

/** Reads single keys from the terminal. Keys typed ahead are kept for the next prompt. */
export function openTerminal(stdin = process.stdin, stdout = process.stdout) {
  const keys = [];
  let wake = null;
  const push = (...ks) => {
    keys.push(...ks);
    wake?.();
  };
  // an escape sequence is one key; a paste arrives as many
  const onData = (d) => push(...(String(d).match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|[\s\S]/gu) ?? []));
  const onEnd = () => push("\x03"); // the terminal went away
  stdin.setEncoding?.("utf8");
  stdin.setRawMode(true);
  stdin.on("data", onData);
  stdin.on("end", onEnd);
  stdin.resume();
  let drawn = 0;
  return {
    async key() {
      while (!keys.length) await new Promise((r) => (wake = r));
      return keys.shift();
    },
    get width() {
      return Math.max(20, (stdout.columns || 80) - 1); // a full line would wrap and throw off the redraw
    },
    /** Replace what was drawn last with these lines: [text, style?]. Cut to the window. */
    draw(lines) {
      const text = lines.map(([s, style = (x) => x]) => style(s.length > this.width ? `${s.slice(0, this.width - 1)}…` : s));
      stdout.write(`${drawn ? `\x1b[${drawn}A` : ""}\r\x1b[J${text.join("\n")}\n`);
      drawn = lines.length;
    },
    /** Leave these lines on screen and start below them. */
    print(lines) {
      this.draw(lines);
      drawn = 0;
    },
    close() {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.setRawMode(false);
      stdin.pause();
    },
  };
}

const actionOf = (key) => (key === "\x1b" || key === "\x03" ? CANCEL : key === "\x1b[Z" ? BACK : key === "\x04" ? REST : null);
const head = (term, title, help) => [[title], ...(help ? wrap(help, term.width - 2).map((l) => [`  ${l}`, dim]) : [])];

/** @param {{ title: string; help?: string; options: { value: any; label: string; hint?: string }[]; initial: any }} q */
export async function select(term, { title, help, options, initial }) {
  let index = Math.max(0, options.findIndex((o) => o.value === initial));
  const pad = Math.max(...options.map((o) => o.label.length));
  for (;;) {
    term.draw([...head(term, title, help), ...options.map((o, i) => [`${i === index ? "❯" : " "} ${o.label.padEnd(pad)}  ${o.hint ?? ""}`.trimEnd(), i === index ? cyan : undefined])]);
    const key = await term.key();
    const action = actionOf(key);
    if (action) return { action };
    if (key === "\r" || key === "\n") return { value: options[index].value };
    if (key === "\x1b[A" || key === "\x1bOA") index = (index - 1 + options.length) % options.length;
    else if (key === "\x1b[B" || key === "\x1bOB") index = (index + 1) % options.length;
    else if (Number(key) >= 1 && Number(key) <= options.length) index = Number(key) - 1;
  }
}

/**
 * A text field that starts on `initial`: Enter keeps it, typing replaces it, Tab puts it in the field to edit.
 * `parse` turns the text into the value, or throws what is wrong with it.
 * @param {{ title: string; help?: string; initial: string; parse: (text: string) => any }} q
 */
export async function input(term, { title, help, initial, parse }) {
  let text = [];
  let at = 0;
  let error = null;
  for (;;) {
    const room = term.width - 4;
    const from = Math.max(0, at - room + 1);
    const shown = text.length
      ? [`❯ ${text.slice(from, at).join("")}▏${text.slice(at, from + room).join("")}`, cyan]
      : [`❯ ${initial}`, cyan];
    term.draw([...head(term, title, help), shown, ...(error ? wrap(error, term.width - 2).map((l) => [`  ${l}`, red]) : [])]);
    const key = await term.key();
    const action = actionOf(key);
    if (action) return { action };
    if (key === "\r" || key === "\n") {
      try {
        return { value: parse(text.length ? text.join("") : initial) };
      } catch (e) {
        error = e.message;
        continue;
      }
    }
    error = null;
    if (key === "\t" && !text.length) {
      text = [...initial];
      at = text.length;
    } else if (key === "\x7f" || key === "\b") {
      if (at) text.splice(--at, 1);
    } else if (key === "\x1b[3~") text.splice(at, 1);
    else if (key === "\x15") [text, at] = [[], 0];
    else if (key === "\x1b[D" || key === "\x1bOD") at = Math.max(0, at - 1);
    else if (key === "\x1b[C" || key === "\x1bOC") at = Math.min(text.length, at + 1);
    else if (key === "\x1b[H" || key === "\x1bOH") at = 0;
    else if (key === "\x1b[F" || key === "\x1bOF") at = text.length;
    else if (!/^[\x00-\x1f]/.test(key)) text.splice(at++, 0, key);
  }
}
