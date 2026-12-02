import type { GhRunner } from "../../src/server/github/gh-api.js";

/**
 * Adapts a fetch-style mock to the `gh api --include` process runner, so transport-level tests can keep
 * describing GitHub as "a request goes in, a Response comes out".
 */
export function ghFromFetch(fetchMock: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Response>): GhRunner {
  return async (_cmd, args, opts) => {
    const i = args.indexOf("api");
    const target = args[i + 1]!;
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1]! : "GET";
    const headers: Record<string, string> = {};
    args.forEach((a, k) => {
      if (a === "-H") {
        const [n, ...v] = args[k + 1]!.split(":");
        headers[n!.toLowerCase()] = v.join(":").trim();
      }
    });
    const url = target === "graphql" ? "https://api.example/graphql" : `https://api.example${target}`;
    const res = await fetchMock(url, { method, headers, body: opts?.input });
    const body = Buffer.from(await res.arrayBuffer());
    const head = [`HTTP/2.0 ${res.status} X`, ...[...res.headers].map(([k, v]) => `${k}: ${v}`)].join("\r\n") + "\r\n\r\n";
    return { code: res.status >= 400 ? 1 : 0, stdout: Buffer.concat([Buffer.from(head), body]), stderr: "" };
  };
}
