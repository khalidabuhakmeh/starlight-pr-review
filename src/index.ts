/**
 * Dev-only PR review plugin. Does nothing for `astro build`/`preview`, or when PR_REVIEW=0.
 * Client entrypoints are referenced by path only, never imported, so no client code reaches the build graph.
 */
import { fileURLToPath } from "node:url";
import { isAbsolute, resolve } from "node:path";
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

import {
  CLIENT_ADAPTER_ID, THUMBS_UP_ICON, TOOLBAR_APP_ID, clientAdapterModuleSource, clientEntry, computeContentPrefix,
  findWorkspaceRoot, registrations, shortPathWarning, viteFsPath, type Registration,
} from "./internal.js";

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
