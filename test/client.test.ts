/**
 * The browser half is hand-written plain JavaScript loaded by the Web shell, so its contract is
 * checked here: the factory registers one settings-namespace card, and the Host callbacks it
 * hands that card write through the credentials remote under the published reference.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

interface ClientDefinition {
  id: string;
  factory(require: (specifier: string) => unknown): any;
}

interface Harness {
  plugin: any;
  registrations: any[];
  dictionaries: any[];
  written: { ref: string; value: string }[];
  removed: string[];
  settingsWrites: { ns: string; ops: any[]; revision: unknown }[];
  slotNames: string[];
}

/** The baseline modules the shell's frozen table hands a factory; the card only renders. */
const react = {
  createElement: () => null,
  useState: (initial: unknown) => [initial, () => {}],
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
};

/** Evaluate `client.js` against a stub loader, returning the definition and its page realm. */
function load(): { definition: ClientDefinition; page: any } {
  const code = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const loaded: ClientDefinition[] = [];
  const page: any = { console, window: { __ModuleLoader__: { load: (entry: ClientDefinition) => loaded.push(entry) } } };
  vm.runInNewContext(code, page);
  assert.equal(loaded.length, 1, "client.js registers exactly one module definition");
  return { definition: loaded[0]!, page };
}

/** Apply the plugin to a fake browser context and record what it registered. */
function harness(options: {
  boot?: unknown;
  set?: (ref: string, value: string) => Promise<unknown>;
  unset?: (ref: string) => Promise<unknown>;
  describe?: () => Promise<unknown>;
  mutate?: (ns: string, ops: any[], revision: unknown) => Promise<unknown>;
} = {}): Harness {
  const { definition, page } = load();
  assert.equal(definition.id, "cursor-to-dsh");
  if (options.boot !== undefined) page.__DSH_CURSOR_TO_DSH__ = options.boot;
  const plugin = definition.factory((specifier: string) => {
    assert.equal(specifier, "react");
    return react;
  });
  const written: Harness["written"] = [];
  const removed: Harness["removed"] = [];
  const settingsWrites: Harness["settingsWrites"] = [];
  const registrations: any[] = [];
  const dictionaries: any[] = [];
  const slotNames: Harness["slotNames"] = [];
  const modelDirectories = {
    directoryFor: (_sessionId: string) => ({
      store: {
        getSnapshot: () => ({ current: { provider: "cursor", model: "m" } }),
        subscribe: () => () => {},
      },
    }),
  };
  const ctx: any = {
    effect: (create: () => unknown) => {
      const disposer = create();
      return typeof disposer === "function" ? disposer : () => {};
    },
    locale: {
      register: (ns: string, dicts: any) => {
        dictionaries.push({ ns, dicts });
        return () => {};
      },
    },
    remote: {
      settings: {
        describe: async () => (await options.describe?.()) ?? {
          ok: true,
          value: { namespaces: [{ ns: "llm-cursor", value: { context: "min" } }] },
        },
        mutate: async (ns: string, ops: any[], revision: unknown) => {
          settingsWrites.push({ ns, ops, revision });
          return (await options.mutate?.(ns, ops, revision)) ?? { ok: true, value: { ns } };
        },
      },
      credentials: {
        set: async (ref: string, value: string) => {
          written.push({ ref, value });
          return (await options.set?.(ref, value)) ?? { ok: true, value: null };
        },
        unset: async (ref: string) => {
          removed.push(ref);
          return (await options.unset?.(ref)) ?? { ok: true, value: null };
        },
      },
    },
    slots: {
      inject: (name: string, callback: () => unknown) => {
        slotNames.push(name);
        return callback();
      },
      register: (registration: any, component: any) => {
        registrations.push({ registration, component });
        return () => {};
      },
    },
  };
  ctx.inject = (_deps: string[], callback: (scope: any) => unknown) =>
    callback({ ...ctx, modelDirectories });
  plugin.apply(ctx);
  return { plugin, registrations, dictionaries, written, removed, settingsWrites, slotNames };
}

/** The provider-card registration, independent of the composer control beside it. */
function providerCard(registrations: any[]): any {
  const found = registrations.find((entry) => entry.registration.name === "settings.models.provider-card");
  assert.ok(found, "provider card registered");
  return found;
}

test("the card registers into the Cursor row's settings namespace", () => {
  const { plugin, registrations, dictionaries, slotNames } = harness();
  assert.deepEqual([...plugin.inject].sort(), ["locale", "remote", "remote.credentials", "remote.settings", "slots"]);
  assert.equal(dictionaries.length, 1);
  assert.equal(dictionaries[0].ns, "cursor-to-dsh");
  for (const key of Object.keys(dictionaries[0].dicts.zh)) {
    assert.ok(dictionaries[0].dicts.en[key], `en copy for ${key}`);
  }
  assert.equal(registrations.length, 1);
  assert.deepEqual(slotNames, ["settings.models.provider-card"]);
  const card = providerCard(registrations);
  assert.equal(card.registration.key, "llm-cursor");
  assert.equal(card.registration.locale, "cursor-to-dsh");
  assert.equal(typeof card.component, "function");
});

test("saving writes the Host-published reference, not a hard-coded name", async () => {
  const { registrations, written, removed } = harness({ boot: { provider: "cursor", keyRef: "MY_CURSOR_KEY" } });
  const injected = providerCard(registrations).registration.inject();
  assert.equal(injected.keyRef, "MY_CURSOR_KEY");
  const answer = await injected.save("  key_abc  ");
  assert.equal(answer.code, undefined);
  assert.deepEqual(written, [{ ref: "MY_CURSOR_KEY", value: "key_abc" }]);
  await injected.clear();
  assert.deepEqual(removed, ["MY_CURSOR_KEY"]);
});

test("a garbled or foreign published reference falls back to the default", async () => {
  for (const keyRef of ["", "not a ref", "cursor/api@key", 7, null]) {
    const injected = providerCard(harness({ boot: { provider: "cursor", keyRef } }).registrations).registration.inject();
    assert.equal(injected.keyRef, "CURSOR_API_KEY", `falls back for ${JSON.stringify(keyRef)}`);
  }
});

test("the reference falls back to CURSOR_API_KEY when the page predates the row", async () => {
  const { registrations, written } = harness();
  const injected = providerCard(registrations).registration.inject();
  assert.equal(injected.keyRef, "CURSOR_API_KEY");
  await injected.save("key_abc");
  assert.deepEqual(written, [{ ref: "CURSOR_API_KEY", value: "key_abc" }]);
});

test("empty, non-ASCII and Host-refused keys answer with their own codes", async () => {
  const empty = providerCard(harness().registrations).registration.inject();
  assert.equal((await empty.save("   ")).code, "empty");
  assert.equal((await empty.save("key_abc def")).code, "format");
  assert.equal((await empty.save("密钥")).code, "format");
  const refused = providerCard(harness({ set: async () => ({ ok: false, error: { message: "Credential storage is read-only" } }) }).registrations).registration.inject();
  const answer = await refused.save("key_abc");
  assert.equal(answer.code, "host");
  assert.equal(answer.message, "Credential storage is read-only");
  const thrown = providerCard(harness({ set: async () => { throw new Error("offline"); } }).registrations).registration.inject();
  assert.equal((await thrown.save("key_abc")).message, "offline");
});

test("the context control reads and writes the plugin's settings namespace", async () => {
  const { plugin, registrations, settingsWrites } = harness({
    describe: async () => ({ ok: true, value: { namespaces: [{ ns: "llm-cursor", value: { context: "max" } }] } }),
  });
  const injected = providerCard(registrations).registration.inject();
  assert.equal(await injected.loadContext(), "max");

  const answer = await injected.saveContext("300k");
  assert.equal(answer.code, undefined);
  assert.equal(settingsWrites.length, 1);
  assert.equal(settingsWrites[0]!.ns, "llm-cursor");
  assert.equal(settingsWrites[0]!.revision, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(settingsWrites[0]!.ops)),
    [{ op: "set", path: ["context"], value: "300k" }]);
  assert.equal(plugin.testing.SETTINGS_NS, "llm-cursor");
});

test("an absent or unreadable context value falls back to the Host default", async () => {
  const missing = providerCard(harness({
    describe: async () => ({ ok: true, value: { namespaces: [{ ns: "llm-cursor", value: {} }] } }),
  }).registrations).registration.inject();
  assert.equal(await missing.loadContext(), "min");

  const unreadable = providerCard(harness({ describe: async () => ({ ok: false, error: { message: "no settings" } }) }).registrations).registration.inject();
  await assert.rejects(() => unreadable.loadContext(), /no settings/);
});

test("a refused context write keeps its Host message", async () => {
  const refused = providerCard(harness({ mutate: async () => ({ ok: false, error: { message: "settings are read-only" } }) }).registrations).registration.inject();
  const answer = await refused.saveContext("max");
  assert.equal(answer.code, "host");
  assert.equal(answer.message, "settings are read-only");
});

test("context values accept named ends and tiers, and reject junk", () => {
  const { plugin } = harness();
  for (const value of ["min", "max", "300k", "1m", "500K", "1.5m"]) assert.ok(plugin.testing.CONTEXT_PATTERN.test(value), value);
  for (const value of ["", "small", "300", "300 kb", "300q"]) assert.ok(!plugin.testing.CONTEXT_PATTERN.test(value), value);
});

test("the model menu uses the selected model's catalog tiers", () => {
  const { plugin } = harness();
  const { effectiveTier, tierKind, parseCatalog } = plugin.testing;
  const tiers = ["256k", "500k"];
  assert.equal(effectiveTier(tiers, "min"), "256k");
  assert.equal(effectiveTier(tiers, "max"), "500k");
  assert.equal(effectiveTier(tiers, "500K"), "500k");
  assert.equal(effectiveTier(tiers, "1m"), "256k");
  assert.equal(effectiveTier([], "max"), undefined);
  assert.equal(tierKind("256k", tiers), "window");
  assert.equal(tierKind("500k", tiers), "max");
  assert.equal(tierKind("300k", ["200k", "300k", "1m"]), "");
  assert.equal(tierKind("200k", ["200k"]), "window");
  assert.equal(JSON.stringify(parseCatalog('{"grok-4.7":["256k","500k"]}')), '{"grok-4.7":["256k","500k"]}');
  assert.equal(JSON.stringify(parseCatalog({ "grok-4.7": ["256k", "500k"] })), '{"grok-4.7":["256k","500k"]}');
  assert.equal(JSON.stringify(parseCatalog({ "grok-4.7": "256k", "": ["1m"], "x": [1, "2m"] })), '{"x":["2m"]}');
  assert.equal(JSON.stringify(parseCatalog("not json")), "{}");
});
