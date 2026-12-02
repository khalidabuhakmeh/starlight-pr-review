/** Redaction for every logger and every DRY_RUN writer. */

const secrets = new Set<string>();

/** Register an exact secret value (token, channel secret) to be masked everywhere. */
export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= 8) secrets.add(value);
}
export function clearSecrets(): void {
  secrets.clear();
}

const MASK = "[REDACTED]";
const PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /(authorization["']?\s*[:=]\s*["']?(?:bearer|token|basic)\s+)[^\s"',}]+/gi,
];
const SENSITIVE_KEY = /^(authorization|x-pr-review-secret|token|access_token|password|secret)$/i;

export function redactString(s: string): string {
  let out = s;
  for (const v of secrets) if (out.includes(v)) out = out.split(v).join(MASK);
  for (const p of PATTERNS) out = out.replace(p, (_m, pre) => (typeof pre === "string" ? pre + MASK : MASK));
  return out;
}

/** Deep-redact any JSON-like value. Returns a copy. */
export function redact<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") return key && SENSITIVE_KEY.test(key) ? MASK : redactString(v);
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v)) return seen.get(v);
    if (v instanceof Error) {
      return { name: v.name, message: redactString(v.message), stack: v.stack ? redactString(v.stack) : undefined };
    }
    if (Array.isArray(v)) {
      const arr: unknown[] = [];
      seen.set(v, arr);
      for (const x of v) arr.push(walk(x));
      return arr;
    }
    const obj: Record<string, unknown> = {};
    seen.set(v, obj);
    for (const [k, x] of Object.entries(v)) obj[redactString(k)] = walk(x, k);
    return obj;
  };
  return walk(value) as T;
}

export interface LogSink {
  debug?(...a: unknown[]): void;
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
}
export interface Logger {
  debug(...a: unknown[]): void;
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
}

const fmt = (a: unknown[]): string =>
  a.map((x) => (typeof x === "string" ? redactString(x) : JSON.stringify(redact(x)))).join(" ");

/** Wrap any sink (Astro logger, console) so everything is redacted. */
export function createLogger(sink: LogSink = console, prefix = "[pr-review]"): Logger {
  const at = (level: "debug" | "info" | "warn" | "error") => (...a: unknown[]) => {
    const fn = sink[level] ?? sink.info;
    fn.call(sink, prefix ? `${prefix} ${fmt(a)}` : fmt(a));
  };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}
