/**
 * DSH plugin entry: registers Cursor as the `cursor` LLM provider route.
 *
 * The key is read per call: DSH credentials (`apiKeyEnv`, default `CURSOR_API_KEY`), then the
 * launch environment, then the `apiKey` config. The Cursor agent works in the session's
 * working directory unless `DSH_CURSOR_CWD` or `cwd` overrides it.
 *
 * The browser half (`client.js`) puts the API-key card in the Cursor row of Settings → Models,
 * so a new install needs no credential file edit: it saves through the Host credentials service
 * under the same reference this module resolves.
 */
import type { Context, Volatile } from "@deepseek-ai/cordis";
import { credentialRef, isCredentialRefName } from "@deepseek-ai/dsh-credentials";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";
import Schema from "@deepseek-ai/schemastery";

import { CursorAdapter } from "./adapter.ts";
import { PROVIDER_ID, setContextPreference } from "./models.ts";
import { createCursorAgent, listCursorModels, prewarmCursor } from "./sdk.ts";
import { closeAllCursorSessions, debug } from "./session.ts";

export const name = "cursor-to-dsh";
export const inject = ["llm"];

/** Page global the browser card reads for the credential reference and the tier map (`client.js`). */
export const BOOT_GLOBAL = "__DSH_CURSOR_TO_DSH__";

/** Settings namespace: the bundle patch's row id, also the Models page card key. */
export const SETTINGS_NS = "llm-cursor";

/** Offered context tiers by model id, refreshed from the live catalog at startup. */
const liveCatalog: Record<string, string[]> = {};

export interface Config {
  /** Volatile so the settings service gives this plugin a namespace and the Models page lists Cursor. */
  apiKeyEnv: Volatile<string> | string;
  apiKey?: string;
  context: Volatile<string> | string;
  /** JSON map of model id to offered context tiers. The host publishes it; the menu reads it. */
  contextCatalog: Volatile<string> | string;
  cwd?: string;
}

export const Config: Schema<Config> = Schema.object({
  apiKeyEnv: Schema.string().role("credential-ref").default("CURSOR_API_KEY").description("Credential / environment variable that holds the Cursor API key.").volatile(),
  apiKey: Schema.string().role("secret").description("Cursor API key, used only when the credential and environment are empty."),
  context: Schema.string().default("min").description("Cursor context tier: min, max, or an offered value such as 300k.").volatile(),
  contextCatalog: Schema.string().default("{}").hidden().description("Cursor context tiers by model id, published from the live catalog.").volatile(),
  cwd: Schema.string().description("Cursor agent working directory; default is the session's directory."),
}) as any;

export function apply(ctx: Context, config: Config): void {
  setContextPreference(config?.context);
  /** The configured reference, or the default when it is absent or not a credential name. */
  const keyRef = (): string => {
    const value = config?.apiKeyEnv;
    const current = typeof value === "string" ? value : value?.get?.();
    const named = typeof current === "string" ? current.trim() : "";
    return isCredentialRefName(named) ? named : "CURSOR_API_KEY";
  };

  const resolveApiKey = async (): Promise<string | undefined> => {
    const ref = keyRef();
    const credentials: any = (ctx as any).get("credentials");
    if (credentials) {
      try {
        const hit = await credentials.resolve(credentialRef(ref));
        if (hit?.value?.trim()) return hit.value.trim();
      } catch (err) {
        debug(`credentials lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const ambient = launchEnvironmentOf(ctx).get(ref)?.value?.trim();
    return ambient || config?.apiKey?.trim() || undefined;
  };

  const cwdFor = (sessionId: string | undefined): string => {
    const override = process.env.DSH_CURSOR_CWD?.trim() || config?.cwd?.trim();
    if (override) return override;
    try {
      const session = sessionId ? (ctx as any).get("sessions")?.get?.(sessionId) : undefined;
      const dir = session ? (ctx as any).get("workingDirectory")?.get?.(session) : undefined;
      if (typeof dir === "string" && dir) return dir;
    } catch (err) {
      debug(`working directory lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return process.cwd();
  };

  const readImage = async (ref: any, signal?: AbortSignal) => {
    const attachments: any = (ctx as any).get("attachments");
    if (!attachments?.readImage) return undefined;
    const stored = await attachments.readImage(ref, signal);
    return { data: Buffer.from(stored.data).toString("base64"), mimeType: stored.ref?.mediaType ?? ref.mediaType };
  };

  const prewarm = /^(0|false|off)$/i.test(process.env.DSH_CURSOR_PREWARM ?? "")
    ? undefined
    : (opts: { apiKey: string; modelId: string }) => void prewarmCursor(opts);

  // Assigned once `publishCatalog` exists. `load()` only calls this after the first await,
  // so the binding is in place before a live catalog can arrive.
  let publishLive: (catalog: Record<string, string[]>) => void = () => {};
  const adapter = new CursorAdapter({
    createAgent: createCursorAgent,
    listModels: listCursorModels,
    resolveApiKey,
    cwdFor,
    readImage,
    prewarm,
    onCatalog: () => {
      void adapter.contextCatalog().then((catalog) => publishLive(catalog)).catch(() => {});
    },
  });
  const ns = (ctx as any).fiber?.entry?.options.id ?? SETTINGS_NS;
  (ctx as any).llm.registerConfigurableProviders([
    { provider: PROVIDER_ID, displayName: "Cursor", settingsNs: ns, settingsPath: [] },
  ]);
  (ctx as any).llm.registerAdapter([PROVIDER_ID], adapter);
  // The browser card sits in the Models row for this settings namespace, so it must name the
  // reference the adapter resolves here — including a renamed `apiKeyEnv`. A page rendered
  // before this row existed has no global and the card falls back to the default name.
  // The tier map rides along because the model menu has no way to ask the catalog itself.
  (ctx as any).on("webserver/index-inject", (table: any[]) => {
    table.push({ kind: "global", name: BOOT_GLOBAL, value: { provider: PROVIDER_ID, keyRef: keyRef(), contextCatalog: { ...liveCatalog } } });
  });
  // A key saved from that card must reach the live catalog at once instead of waiting for the
  // catalog cache to expire; the client refreshes its model lists on the same event.
  let publishedCatalog = "";
  /** Publish the live tier map: the page global on the next load, settings for the open page. */
  const publishCatalog = (catalog: Record<string, string[]>) => {
    for (const key of Object.keys(liveCatalog)) delete liveCatalog[key];
    Object.assign(liveCatalog, catalog);
    const settings = (ctx as any).get?.("settings");
    if (!settings || typeof settings.mutate !== "function") return;
    const value = JSON.stringify(catalog);
    if (value === publishedCatalog) return;
    publishedCatalog = value;
    (ctx as any).logger?.info?.(`cursor context catalog: ${Object.keys(catalog).length} models`);
    void Promise.resolve(settings.mutate(ns, [{ op: "set", path: ["contextCatalog"], value }])).catch((err: unknown) => {
      publishedCatalog = "";
      const line = `context catalog publish failed: ${err instanceof Error ? err.message : String(err)}`;
      debug(line);
      (ctx as any).logger?.warn?.(line);
    });
  };
  publishLive = (catalog) => {
    if (Object.keys(catalog).length > 0) publishCatalog(catalog);
  };
  // Credentials and the settings service can still be starting when this plugin applies, and a
  // fallback catalog has no context sizes. Keep trying until a keyed listing publishes tiers.
  let disposed = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleRefresh = (attempt: number) => {
    if (disposed || attempt > 6) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      refreshCatalog(attempt);
    }, Math.min(30_000, 1000 * 2 ** attempt));
    refreshTimer.unref?.();
  };
  const refreshCatalog = (attempt = 0) => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (disposed) return;
    adapter.invalidateCatalog();
    void resolveApiKey()
      .then((key) => (key ? adapter.listModels(PROVIDER_ID) : undefined))
      .then(() => adapter.contextCatalog())
      .then((catalog) => {
        if (Object.keys(catalog).length === 0) scheduleRefresh(attempt + 1);
      })
      .catch((err: unknown) => {
        debug(`context catalog refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        scheduleRefresh(attempt + 1);
      });
  };
  (ctx as any).on("credentials/reference-updated", () => refreshCatalog());
  ctx.effect(() => () => {
    disposed = true;
    if (refreshTimer) clearTimeout(refreshTimer);
    closeAllCursorSessions();
  }, "cursor sessions");
  refreshCatalog();
}
