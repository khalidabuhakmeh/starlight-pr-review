import type { ChannelStatus } from "../shared/types.js";

/** Normalise an address string: strip brackets and zone id, lowercase. */
function norm(a: string): string {
  return a.trim().replace(/^\[|\]$/g, "").replace(/%.+$/, "").toLowerCase();
}

export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const a = norm(address);
  if (a === "localhost" || a === "::1") return true;
  const v4 = (s: string) => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
    return !!m && m.slice(1).every((o) => Number(o) <= 255) && Number(m[1]) === 127;
  };
  if (v4(a)) return true;
  if (a.startsWith("::ffff:")) {
    const rest = a.slice(7);
    if (v4(rest)) return true;
    return /^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(rest);
  }
  return false;
}

/** Early indicator from `config.server.host`: false/undefined = loopback, true = all interfaces, string = that host. */
export function configHostIsLoopback(host: unknown): boolean {
  if (host === undefined || host === false || host === null) return true;
  if (host === true) return false;
  return typeof host === "string" && isLoopbackAddress(host);
}

export interface BoundAddress {
  address: string;
  port: number;
}

/**
 * Everything is denied until `astro:server:start({address})` confirms a loopback bind.
 * The bound address is authoritative; config.server.host is only advisory.
 */
export class Guard {
  private bound: BoundAddress | null = null;
  private loopback = false;

  setBound(addr: BoundAddress | null | undefined): void {
    this.bound = addr ?? null;
    this.loopback = !!addr && isLoopbackAddress(addr.address);
  }
  get enabled(): boolean {
    return this.loopback;
  }
  get port(): number | undefined {
    return this.bound?.port;
  }
  get reason(): "non-loopback" | "pending" | "no-address" | null {
    if (this.loopback) return null;
    if (!this.bound) return "pending";
    return this.bound.address ? "non-loopback" : "no-address";
  }
  /** Host headers accepted: localhost / 127.0.0.1 / [::1] with the actual port. */
  allowedHosts(): Set<string> {
    const p = this.bound?.port;
    return p === undefined ? new Set() : new Set([`localhost:${p}`, `127.0.0.1:${p}`, `[::1]:${p}`]);
  }
  status(): ChannelStatus {
    return this.enabled ? { enabled: true } : { enabled: false, reason: this.reason as "non-loopback" | "pending" | "no-address" };
  }
}
