// Is the app at ui.appUrl running? Decides whether the dashboard's "Launch app" button works.
// Only opens a connection and closes it: an HTTP request every few seconds would fill the dev server's log.
import { connect } from "node:net";

/** Where to connect for a URL: { host, port }, or null when it isn't an http(s) one. */
export function appAddress(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    return { host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port) || (u.protocol === "https:" ? 443 : 80) };
  } catch {
    return null;
  }
}

function listening(host, port, timeoutMs) {
  return new Promise((done) => {
    const s = connect({ host, port });
    const end = (up) => {
      clearTimeout(timer);
      s.destroy();
      done(up);
    };
    const timer = setTimeout(end, timeoutMs, false);
    s.once("connect", () => end(true));
    s.once("error", () => end(false));
  });
}

/** True when something accepts connections at the URL. Never throws. */
export async function appRunning(url, timeoutMs = 1000) {
  const at = appAddress(url);
  if (!at) return false;
  // a dev server on "localhost" may listen on IPv4 or IPv6 only
  const hosts = at.host === "localhost" ? ["127.0.0.1", "::1"] : [at.host];
  return (await Promise.all(hosts.map((h) => listening(h, at.port, timeoutMs)))).some(Boolean);
}
