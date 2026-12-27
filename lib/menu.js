// A small arrow-key menu for the terminal.

/** Apply one chunk of key presses to the selected index. */
export function pressKeys(index, count, chunk) {
  if (chunk === "\x1b") return { index, done: "cancel" }; // Esc on its own; arrows arrive as one longer chunk
  for (const key of chunk.match(/\x1b[[O][A-Z]|[\s\S]/g) ?? []) {
    if (key === "\x03") return { index, done: "cancel" };
    if (key === "\r" || key === "\n") return { index, done: "ok" };
    if (/^\x1b[[O]A$/.test(key) || key === "k") index = (index - 1 + count) % count;
    else if (/^\x1b[[O]B$/.test(key) || key === "j") index = (index + 1) % count;
    else if (Number(key) >= 1 && Number(key) <= count) index = Number(key) - 1;
  }
  return { index, done: null };
}

/**
 * Ask for one of `options`. Resolves to its value, or undefined when the user cancels (Esc, Ctrl-C).
 * @param {{ value: any; label: string; hint?: string }[]} options
 */
export function select(title, options, initial, { stdin = process.stdin, stdout = process.stdout } = {}) {
  let index = Math.max(0, options.findIndex((o) => o.value === initial));
  const width = Math.max(...options.map((o) => o.label.length));
  const draw = (again) => {
    const lines = options.map((o, i) => {
      // cut to the window: a wrapped line would throw off the redraw
      const text = `${i === index ? "❯" : " "} ${o.label.padEnd(width)}  ${o.hint ?? ""}`.slice(0, (stdout.columns || 80) - 1);
      return i === index ? `\x1b[36m${text}\x1b[0m` : text;
    });
    stdout.write(`${again ? `\x1b[${options.length}A\r\x1b[J` : ""}${lines.join("\n")}\n`);
  };
  stdout.write(`${title}  (↑/↓ and Enter)\n`);
  draw(false);
  return new Promise((resolve) => {
    const onData = (data) => {
      const r = pressKeys(index, options.length, String(data));
      if (r.index !== index) {
        index = r.index;
        draw(true);
      }
      if (!r.done) return;
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      resolve(r.done === "ok" ? options[index].value : undefined);
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}
