import { ParseError } from "./parse-error.js";
import type { ProxyCreate, ProxyType } from "./proxy-types.js";

/**
 * This module must stay side-effect free and renderer-safe: it is published as the
 * `@ant0/schemas/proxy-parse` subpath so the desktop webview can use it without the package barrel
 * (which compiles Ajv validators at import and needs `unsafe-eval`). Import only `./errors.js` and
 * types; no Node built-ins, no top-level work.
 */

/** Stable, input-free reason for a rejected line (see {@link inspectProxyLine}). */
export type ProxyParseCode =
  | "empty"
  | "whitespace"
  | "not_url"
  | "bad_scheme"
  | "has_path"
  | "missing_host"
  | "bad_host"
  | "bad_ipv6_host"
  | "bad_port"
  | "port_range"
  | "ipv6_bracket"
  | "ipv6_bare"
  | "missing_port"
  | "trailing"
  | "bad_encoding"
  | "socks4_password"
  | "expected_form";

/**
 * Internal failure carrying the code and the offending fragment. It never leaves this module:
 * `parseProxyUrl`/`parseProxyLine` rethrow it as a {@link ParseError} with the generic message
 * only, so thrown errors never echo input or credentials.
 */
class ProxyParseFailure extends Error {
  constructor(
    readonly code: ProxyParseCode,
    message: string,
    readonly fragment?: string,
  ) {
    super(message);
  }
}

function fail(code: ProxyParseCode, message: string, fragment?: string): never {
  throw new ProxyParseFailure(code, message, fragment);
}

const SCHEME_ALIASES: Record<string, ProxyType> = {
  http: "http",
  https: "https",
  socks5: "socks5",
  socks5h: "socks5",
  socks4: "socks4",
  socks4a: "socks4",
};

const DEFAULT_PORTS: Record<ProxyType, number> = {
  http: 80,
  https: 443,
  socks5: 1080,
  socks4: 1080,
};

/** Same character rules as `proxy-v1.schema.json#/properties/host` (bare IPv6, no brackets). */
const HOST_RE = /^[^\s/\\@?#[\]]+$/;
const PORT_RE = /^\d{1,5}$/;
const URL_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/;
/** `host[:port]` (bracketed IPv6 allowed) immediately followed by a path/query/fragment char. */
const PATH_AFTER_HOST_PORT = /^(?:\[[^\]]*\]|[^:[/?#]+)(?::\d*)?[/?#]/;

export interface ParsedHostPort {
  host: string;
  port: number;
}

/** Display form used for default names: IPv6 hosts are bracketed. */
export function formatHostPort(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

function parsePort(text: string): number {
  if (!PORT_RE.test(text)) fail("bad_port", "invalid port: expected 1..65535", text);
  const port = Number(text);
  if (port < 1 || port > 65535) fail("port_range", "port is out of range 1..65535", String(port));
  return port;
}

function checkHost(host: string): string {
  if (host === "") fail("missing_host", "missing host");
  if (!HOST_RE.test(host)) fail("bad_host", "invalid host", host);
  return host;
}

/**
 * An unbracketed `a:b:c...` is an IPv6 literal (not `host:port[:user:pass]`) when it contains
 * `::`, or when it has two or more colons and the segment after the first one is not a port.
 * Only hex digits, dots and colons are considered so `host:8080:user:pass` never matches.
 */
function looksLikeBareIpv6(text: string): boolean {
  if (!/^[0-9A-Fa-f:.]+$/.test(text)) return false;
  const colons = text.split(":").length - 1;
  if (colons < 2) return false;
  if (text.includes("::")) return true;
  const second = text.split(":")[1] ?? "";
  return !PORT_RE.test(second);
}

/**
 * Parse `host:port`, `[v6]:port`, or a bare host (port optional when `defaultPort` is given).
 * Returns the remaining text after the port (starting with `:`) so callers can consume
 * `:user:pass` suffixes.
 */
function splitHostPort(
  text: string,
  defaultPort?: number,
): { host: string; port: number; rest: string } {
  let host: string;
  let after: string;
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close < 0) fail("ipv6_bracket", "unterminated IPv6 bracket");
    host = text.slice(1, close);
    after = text.slice(close + 1);
    if (!host.includes(":")) fail("bad_ipv6_host", "invalid IPv6 host", host);
  } else {
    if (looksLikeBareIpv6(text)) {
      fail("ipv6_bare", "IPv6 hosts must be written in brackets, e.g. [2001:db8::1]:1080");
    }
    const colon = text.indexOf(":");
    host = colon < 0 ? text : text.slice(0, colon);
    after = colon < 0 ? "" : text.slice(colon);
  }
  checkHost(host);
  if (after === "") {
    if (defaultPort === undefined) fail("missing_port", "missing port");
    return { host, port: defaultPort, rest: "" };
  }
  if (!after.startsWith(":")) fail("trailing", "unexpected text after host", after);
  const next = after.indexOf(":", 1);
  const portText = next < 0 ? after.slice(1) : after.slice(1, next);
  const rest = next < 0 ? "" : after.slice(next);
  if (portText === "") {
    if (defaultPort === undefined) fail("missing_port", "missing port");
    return { host, port: defaultPort, rest };
  }
  return { host, port: parsePort(portText), rest };
}

function decodeComponent(text: string, what: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    fail("bad_encoding", `invalid percent-encoding in ${what}`);
  }
}

function splitUserInfo(
  userInfo: string,
  decode: boolean,
): { username?: string; password?: string } {
  const colon = userInfo.indexOf(":");
  let username = colon < 0 ? userInfo : userInfo.slice(0, colon);
  let password: string | undefined = colon < 0 ? undefined : userInfo.slice(colon + 1);
  if (decode) {
    username = decodeComponent(username, "username");
    if (password !== undefined) password = decodeComponent(password, "password");
  }
  const out: { username?: string; password?: string } = {};
  if (username !== "") out.username = username;
  if (password !== undefined && password !== "") out.password = password;
  return out;
}

function build(
  type: ProxyType,
  host: string,
  port: number,
  creds: { username?: string; password?: string },
): ProxyCreate {
  if (type === "socks4" && creds.password !== undefined) {
    fail(
      "socks4_password",
      "SOCKS4 proxies have a user ID but no password; remove the password or use socks5",
    );
  }
  const out: ProxyCreate = { name: formatHostPort(host, port).slice(0, 120), type, host, port };
  if (creds.username !== undefined) out.username = creds.username;
  if (creds.password !== undefined) out.password = creds.password;
  return out;
}

/** Run a parser and rethrow its failure as a {@link ParseError} carrying the generic message only. */
function generic<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ProxyParseFailure) throw new ParseError(error.message);
    throw error;
  }
}

/** Outcome of {@link inspectProxyLine}. */
export type ProxyLineInspection =
  | { ok: true; proxy: ProxyCreate }
  | {
      ok: false;
      code: ProxyParseCode;
      /** The same generic message `parseProxyLine` throws. */
      message: string;
      /**
       * The offending piece of the input (host, port text, scheme, trailing text), when the
       * code has one. It can contain user input: show it on screen to the person who typed it,
       * but never log it, send it anywhere or put it in an error.
       */
      fragment?: string;
    };

/**
 * `parseProxyLine` as a result instead of a throw, with the stable failure code (and the
 * offending fragment) so a UI can phrase its own message. Same grammar, same checks, same order.
 * Unlike a thrown error, a failure here may carry input fragments; see {@link ProxyLineInspection}.
 */
export function inspectProxyLine(line: string): ProxyLineInspection {
  try {
    return { ok: true, proxy: proxyLine(line) };
  } catch (error) {
    if (error instanceof ProxyParseFailure) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        ...(error.fragment === undefined ? {} : { fragment: error.fragment }),
      };
    }
    throw error;
  }
}

/**
 * Parse `scheme://[user[:pass]@]host[:port][/]` for `http`, `https`, `socks5` (and `socks5h`,
 * mapped to `socks5`) and `socks4` (and `socks4a`, mapped to `socks4`; no password). Credentials before `@` are percent-decoded; a raw `@` inside the password
 * is tolerated (the last `@` separates user info from the host). Missing port falls back to
 * 80 / 443 / 1080. The provider export form `scheme://host:port:user:pass` is also accepted;
 * its credentials are taken verbatim (no percent-decoding).
 *
 * @throws {ParseError}
 */
export function parseProxyUrl(url: string): ProxyCreate {
  return generic(() => proxyUrl(url));
}

function proxyUrl(url: string): ProxyCreate {
  const m = URL_RE.exec(url.trim());
  if (!m) fail("not_url", "not a proxy URL: expected scheme://host:port");
  const scheme = (m[1] ?? "").toLowerCase();
  const type = SCHEME_ALIASES[scheme];
  if (!type) {
    fail("bad_scheme", "unsupported proxy type: expected http, https, socks5 or socks4", scheme);
  }
  let rest = m[2] ?? "";
  // Strip an optional trailing "/" (providers often paste "http://host:port/").
  if (rest.endsWith("/")) rest = rest.slice(0, -1);
  const at = rest.lastIndexOf("@");
  const userInfo = at < 0 ? "" : rest.slice(0, at);
  const hostPort = at < 0 ? rest : rest.slice(at + 1);
  // With "@" the host:port part must be clean; without it only the host/port segment is checked
  // so a "/" inside a verbatim ":user:pass" suffix is not mistaken for a path.
  if (at >= 0 ? /[/?#]/.test(hostPort) : PATH_AFTER_HOST_PORT.test(hostPort)) {
    fail("has_path", "proxy URL must not contain a path, query or fragment");
  }
  const { host, port, rest: tail } = splitHostPort(hostPort, DEFAULT_PORTS[type]);
  if (at >= 0) {
    if (tail !== "") fail("trailing", "unexpected text after port", tail);
    return build(type, host, port, splitUserInfo(userInfo, true));
  }
  if (tail === "") return build(type, host, port, {});
  // scheme://host:port:user:pass (a common provider export format); credentials verbatim.
  const creds = splitUserInfo(tail.slice(1), false);
  if (creds.username === undefined && creds.password === undefined) {
    fail("trailing", "unexpected text after port", tail);
  }
  return build(type, host, port, creds);
}

/**
 * Parse one provider-style line. Accepted forms (type defaults to `http`):
 *
 * - `host:port`
 * - `host:port:user:pass` (a password may itself contain `:`)
 * - `user:pass@host:port`
 * - `scheme://...` (delegates to `parseProxyUrl`)
 *
 * IPv6 hosts must be bracketed, e.g. `[2001:db8::1]:1080:user:pass`.
 *
 * @throws {ParseError}
 */
export function parseProxyLine(line: string): ProxyCreate {
  return generic(() => proxyLine(line));
}

function proxyLine(line: string): ProxyCreate {
  const text = line.trim();
  if (text === "") fail("empty", "empty proxy line");
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) return proxyUrl(text);
  if (/\s/.test(text)) fail("whitespace", "proxy line must not contain whitespace");

  const at = text.lastIndexOf("@");
  if (at >= 0) {
    const creds = splitUserInfo(text.slice(0, at), false);
    const { host, port, rest } = splitHostPort(text.slice(at + 1));
    if (rest !== "") fail("trailing", "unexpected text after port", rest);
    return build("http", host, port, creds);
  }

  const { host, port, rest } = splitHostPort(text);
  if (rest === "") return build("http", host, port, {});
  // rest is ":user[:pass[:more...]]"; everything after the user's colon is the password.
  const creds = splitUserInfo(rest.slice(1), false);
  if (creds.username === undefined && creds.password === undefined) {
    fail("expected_form", "expected host:port or host:port:user:pass");
  }
  return build("http", host, port, creds);
}

export interface ProxyLineError {
  /** 1-based line number in the input text. */
  line: number;
  message: string;
}

export interface ParsedProxyLines {
  proxies: ProxyCreate[];
  errors: ProxyLineError[];
}

/** Parse a multi-line provider export; blank lines and `#` comments are skipped. */
export function parseProxyLines(text: string): ParsedProxyLines {
  const proxies: ProxyCreate[] = [];
  const errors: ProxyLineError[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    try {
      proxies.push(parseProxyLine(line));
    } catch (error) {
      errors.push({
        line: index + 1,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
  return { proxies, errors };
}
