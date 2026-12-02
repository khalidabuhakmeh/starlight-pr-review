/**
 * Dev-only PR review plugin. Does nothing for `astro build`/`preview`, or when PR_REVIEW=0.
 * Client entrypoints are referenced by path only, never imported, so no client code reaches the build graph.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";
import { VT_HEAD_SCRIPT } from "./client/vt.js";
import { registerSourceTagging, registerSourceTaggingPost } from "./markdown/register.js";
import type { PrReviewAdapter } from "./adapters/types.js";
import { resolveServerAdapter } from "./adapters/defaults.js";
import { registerApi } from "./server/api.js";
import { createChannel } from "./server/channel.js";
import { dryRunFromEnv } from "./server/github/transport.js";
import { configHostIsLoopback, Guard } from "./server/guard.js";
import { createLogger } from "./server/log.js";
import { unsafeRuntimeDir } from "./server/safe-root.js";

/** Client sources ship as .ts under src/client; when running from dist/ they sit in ../src/client. */
function clientEntry(name: string): string {
  const here = fileURLToPath(new URL(`./client/${name}`, import.meta.url));
  return existsSync(here) ? here : fileURLToPath(new URL(`../src/client/${name}`, import.meta.url));
}

/**
 * Nearest ancestor of `start` (inclusive) that marks a workspace root: a package.json with `workspaces`,
 * `pnpm-workspace.yaml` or `lerna.json`. Falls back to `start`. (Replaces vite's searchForWorkspaceRoot, which is not a declared dependency.)
 */
export function findWorkspaceRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml")) || existsSync(join(dir, "lerna.json"))) return dir;
    try {
      if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))?.workspaces) return dir;
    } catch {
      /* no or unreadable package.json */
    }
    const up = dirname(dir);
    if (up === dir) return resolve(start);
    dir = up;
  }
}

export const TOOLBAR_APP_ID = "pr-review";

/**
 * Toolbar icon: a thumbs-up outline in the dev toolbar's own style (rendered 20×20, white via currentColor).
 * Path data from Lucide's "thumbs-up" icon (ISC License, https://lucide.dev).
 */
const THUMBS_UP_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M7 10v12"/>' +
  '<path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>' +
  "</svg>";

export type { PrReviewAdapter, ClientAdapter, PrReviewTheme, SectionLabelContext, PreviewUrlContext } from "./adapters/types.js";

export interface PrReviewOptions {
  /** Site-specific hooks; every hook is optional. See `adapters/types.ts`. */
  adapter?: PrReviewAdapter;
  /** Starlight sidebar config, used by the default section labels. `starlightPrReview` fills it in. */
  sidebar?: readonly unknown[];
  /**
   * Used by the generated review config of the `starlight-pr-review` CLI: if the site already registers the plugin itself,
   * that registration (and its adapter) wins and this instance stays inert. Site code normally never sets this.
   */
  yieldToSite?: boolean;
}

/**
 * Per-process record of which instance owns the review UI for a project root. Cleared when the dev server closes
 * (and on restart), so config reloads start fresh.
 */
interface Registration {
  yielding: boolean;
  /** Turns the registered instance off (used when a site registration arrives after a yielding one). */
  deactivate: () => void;
  moduleSource: () => string;
  /** The owning integration object; the entry is stale unless it is still in the config's integration list. */
  ref: AstroIntegration;
  toolbarAdded: boolean;
}
const registrations = new Map<string, Registration>();
/** Test hook: forget all registrations. */
export function resetRegistrations(): void {
  registrations.clear();
}

export const CLIENT_ADAPTER_ID = "virtual:starlight-pr-review/client-adapter";

/**
 * Docs content directory relative to the git root, with a trailing slash. Starlight loads docs from `<srcDir>/content/docs`.
 * `gitRoot` defaults to `git rev-parse --show-toplevel` run in `root`; without a repository the directory is relative to `root`.
 */
export function computeContentPrefix(srcDir: string, root: string, gitRoot?: string): string {
  const real = (p: string) => {
    try {
      return realpathSync.native(p); // expands Windows 8.3 short names (RUNNER~1) so both sides compare equal
    } catch {
      return resolve(p);
    }
  };
  let top = gitRoot;
  if (top === undefined) {
    try {
      top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      top = root;
    }
  }
  const rel = relative(real(top), real(resolve(srcDir, "content/docs"))).split("\\").join("/");
  return rel ? `${rel}/` : "";
}

/**
 * On Windows, a project reached through an 8.3 short path (`C:\\Users\\RUNNER~1\\...`) differs from the long path Astro
 * resolves for Starlight's page route, so Astro does not recognise the route and skips injected page scripts (no review UI).
 * Returns a warning when `root` is such a path, else undefined. `native` is injectable for tests.
 */
export function shortPathWarning(root: string, platform: string = process.platform, native: (p: string) => string = realpathSync.native): string | undefined {
  if (platform !== "win32") return undefined;
  let long: string;
  try {
    long = native(root);
  } catch {
    return undefined;
  }
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (norm(long) === norm(root)) return undefined;
  return `the project path ${root} is a Windows 8.3 short path; Astro will not inject the review UI. Run from the long path: ${long}`;
}

/** Vite wants forward slashes in absolute import specifiers (`C:/x/y.ts`); a no-op on POSIX. */
export function viteFsPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Source of the virtual module that hands the site's client adapter and theme to the page. */
export function clientAdapterModuleSource(clientPath: string | undefined, theme: unknown): string {
  return (
    (clientPath ? `import site from ${JSON.stringify(clientPath)};\n` : "const site = {};\n") +
    `export const theme = ${JSON.stringify(theme)};\nexport default site;\n`
  );
}

export default function prReview(options: PrReviewOptions = {}): AstroIntegration {
  const resolved = resolveServerAdapter(options.adapter, options.sidebar);
  let contentPrefix = "";
  // Security core (T1.2): every endpoint is denied until astro:server:start confirms a loopback bind.
  const guard = new Guard();
  const channel = createChannel({ guard, statusExtra: () => ({ dryRun: dryRunFromEnv() }) });
  let active = false;
  let tagging = false;
  let rootKey = "";
  let myModuleSource = (): string => "";
  const integrationRef: AstroIntegration = {
    name: "pr-review",
    hooks: {
      "astro:config:setup": ({ command, config, updateConfig, addDevToolbarApp, injectScript, logger }) => {
        if (command !== "dev") return;
        if (process.env.PR_REVIEW === "0") return;
        rootKey = fileURLToPath(config.root);
        const yielding = options.yieldToSite === true;
        // Other registrations are visible either through the integration list (raw integrations, either order) or
        // through the registry (instances added by Starlight's addIntegration that ran before this one).
        const self = integrationRef;
        const all = ((config as { integrations?: readonly { name?: string }[] }).integrations ?? []) as readonly unknown[];
        // Newer Astro hands the hooks a copy of each integration object, so identity is not enough: the same setup hook function marks a copy of the same instance.
        const same = (a: unknown, b: AstroIntegration): boolean => {
          if (a === b) return true;
          const hook = (a as AstroIntegration | undefined)?.hooks?.["astro:config:setup"];
          return hook !== undefined && hook === b.hooks["astro:config:setup"];
        };
        const listed = all.some((i) => i && !same(i, self) && (i as { name?: string }).name === "pr-review");
        let existing = registrations.get(rootKey);
        if (existing && !all.some((i) => same(i, existing!.ref))) existing = undefined; // left over from an earlier config load
        let takeover: Registration | undefined;
        if (existing) {
          if (yielding || !existing.yielding) {
            logger.warn("PR review is already registered for this site; this second registration stays inert (the first one is used).");
            return;
          }
          takeover = existing; // a site registration arriving after a launcher one wins
        } else if (yielding && listed) {
          logger.warn("PR review is already registered by the site; the launcher's registration stays inert (the site's adapter is used).");
          return;
        }
        if (takeover) {
          takeover.deactivate();
          logger.warn("PR review was already added by the launcher; the site's own registration (and adapter) replaces it.");
        }
        const entry: Registration = {
          yielding,
          deactivate: () => { active = false; },
          moduleSource: () => myModuleSource(),
          ref: integrationRef,
          toolbarAdded: takeover?.toolbarAdded ?? false,
        };
        registrations.set(rootKey, entry);
        active = true;

        logger.info("PR review integration active (dev only)");
        const shortWarn = shortPathWarning(rootKey);
        if (shortWarn) logger.warn(shortWarn);

        if (!entry.toolbarAdded) {
          addDevToolbarApp({
            id: TOOLBAR_APP_ID,
            name: "PR Review",
            icon: THUMBS_UP_ICON,
            entrypoint: clientEntry("toolbar-app.ts"),
          });
          entry.toolbarAdded = true;
        }
        tagging = registerSourceTagging(config.markdown.processor, logger);
        contentPrefix = computeContentPrefix(fileURLToPath(config.srcDir), fileURLToPath(config.root));
        const clientPath = resolved.client
          ? resolved.client.startsWith(".") || isAbsolute(resolved.client)
            ? viteFsPath(resolve(fileURLToPath(config.root), resolved.client))
            : resolved.client
          : undefined;
        const resolvedId = "\0" + CLIENT_ADAPTER_ID;
        myModuleSource = () => clientAdapterModuleSource(clientPath, options.adapter?.theme ?? {});
        // The plugin's client files live in this package, which may be outside the site's Vite workspace (npx cache, another checkout).
        const fsAllow = [
          ...(config.vite?.server?.fs?.allow ?? []),
          ...(config.vite?.server?.fs?.allow?.length ? [] : [findWorkspaceRoot(fileURLToPath(config.root))]),
          fileURLToPath(new URL("../", import.meta.url)),
        ];
        updateConfig({
          vite: {
            server: { fs: { allow: fsAllow } },
            plugins: [
              {
                name: "starlight-pr-review:client-adapter",
                resolveId: (id: string) => (id === CLIENT_ADAPTER_ID ? resolvedId : undefined),
                // Only the site's explicit theme goes to the page; the drawer stylesheet carries the defaults.
                // The registered owner's module wins, even if an earlier (replaced) instance's plugin answers first.
                load: (id: string) => (id === resolvedId ? (registrations.get(rootKey)?.moduleSource() ?? myModuleSource()) : undefined),
              },
            ],
          },
        });
        // The secret is only safe in the page because the API is loopback-only (see server/channel.ts).
        injectScript("page", channel.scriptSource());
        injectScript("page", `import ${JSON.stringify(viteFsPath(clientEntry("main.ts")))};`);
        // Opt-in cross-document view transitions (T1.18): a tiny sync script that only acts while review mode is on.
        injectScript("head-inline", VT_HEAD_SCRIPT);
        if (!configHostIsLoopback(config.server?.host)) {
          logger.warn("server.host is not loopback: PR review API will stay disabled");
        }
      },
      // After every other integration (Expressive Code included) has registered its plugins.
      "astro:config:done": ({ config, logger }) => {
        if (active && tagging) registerSourceTaggingPost(config.markdown.processor, logger);
      },
      "astro:server:setup": ({ server, logger }) => {
        if (!active) return;
        const unsafe = unsafeRuntimeDir(server.config.root);
        if (unsafe) {
          active = false; // stay inert: no middleware, no API, and astro:server:start never enables the guard
          logger.error(`PR review disabled: ${unsafe}. A symlink there could redirect the plugin's file writes.`);
          return;
        }
        server.middlewares.use("/__pr-review", (req, res, next) => channel.middleware(req, res, next));
        registerApi(channel, { root: server.config.root, logger: createLogger(logger, ""), contentPrefix, adapter: options.adapter, sidebar: options.sidebar });
      },
      "astro:server:done": () => {
        if (rootKey) registrations.delete(rootKey);
      },
      "astro:server:start": ({ address, logger }) => {
        if (!active) return;
        guard.setBound(address);
        const log = createLogger(logger, "");
        if (guard.enabled) log.info(`review API enabled on ${address.address}:${address.port} (loopback)`);
        else log.error(`review API DISABLED: dev server is bound to ${address.address} (non-loopback). Run without --host.`);
      },
    },
  };
  return integrationRef;
}

/**
 * Starlight plugin form: adds the integration and hands it the sidebar config for section labels.
 * Use in `starlight({ plugins: [starlightPrReview()] })`.
 */
export function starlightPrReview(options: Pick<PrReviewOptions, "adapter"> = {}) {
  return {
    name: "starlight-pr-review",
    hooks: {
      "config:setup": ({ config, addIntegration }: { config: { sidebar?: readonly unknown[] }; addIntegration: (i: AstroIntegration) => void }) => {
        addIntegration(prReview({ adapter: options.adapter, sidebar: config.sidebar }));
      },
    },
  };
}
