import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DetectUserLocaleMiddleware, {
	type I18nHttpContext,
	type RequestValidatorLike,
} from "../../src/middleware.js";
import { Rosetta } from "../../src/Rosetta.js";
import RosettaProvider, {
	type RosettaAppContext,
	type RosettaProviderConfig,
} from "../../src/RosettaProvider.js";
import { clearI18n, getI18n } from "../../src/services/main.js";

/**
 * The engine's module singleton, stubbed.
 *
 * Mocked rather than imported for real because what is under test is the
 * CONTRACT — the provider pushes a plugin into the package's default export —
 * not what inker does with it afterwards. Importing the real one would also
 * pull a native binding into a unit test that has no use for it.
 */
const enginePlugins: Array<
	(engine: { global(n: string, v: unknown): void }) => void
> = [];

/**
 * What the engine module's default export IS, per test.
 *
 * The provider duck-types it: an engine with `use()` gets the plugin enqueued,
 * one that only publishes globals gets the plugin applied directly. Both shapes
 * are real — a plugin registrar and a live engine — so a fixed mock could only
 * ever exercise one of them. Read through a getter so a test can swap it after
 * the module is mocked.
 */
const PLUGGABLE_ENGINE = {
	use(plugin: (engine: { global(n: string, v: unknown): void }) => void) {
		enginePlugins.push(plugin);
	},
};
let engineModuleDefault: unknown = PLUGGABLE_ENGINE;

vi.mock("@c9up/inker", () => ({
	get default() {
		return engineModuleDefault;
	},
}));

function buildApp(
	i18nConfig?: RosettaProviderConfig,
	services: Record<string, unknown> = {},
): RosettaAppContext {
	const bindings = new Map<unknown, () => unknown>();
	const cache = new Map<unknown, unknown>();
	for (const [token, value] of Object.entries(services)) {
		bindings.set(token, () => value);
	}
	return {
		container: {
			has(token) {
				return bindings.has(token);
			},
			singleton(token, factory) {
				bindings.set(token, factory);
			},
			async resolve<T>(token: unknown): Promise<T> {
				if (cache.has(token)) return cache.get(token) as T;
				const factory = bindings.get(token);
				if (!factory) throw new Error(`not registered: ${String(token)}`);
				const value = await factory();
				cache.set(token, value);
				return value as T;
			},
		},
		config: {
			get<T>(key: string): T | undefined {
				return key === "i18n" ? (i18nConfig as T | undefined) : undefined;
			},
		},
	};
}

describe("rosetta > RosettaProvider", () => {
	beforeEach(() => {
		enginePlugins.length = 0;
		engineModuleDefault = PLUGGABLE_ENGINE;
	});
	afterEach(() => clearI18n());

	it("register binds the class and all Ream/Adonis aliases", async () => {
		const app = buildApp({ defaultLocale: "en" });
		const provider = new RosettaProvider(app);
		provider.register();

		const viaClass = await app.container.resolve<Rosetta>(Rosetta);
		const viaAlias = await app.container.resolve<Rosetta>("i18n");
		const viaInker = await app.container.resolve<Rosetta>("rosetta");
		expect(viaClass).toBeInstanceOf(Rosetta);
		expect(viaAlias).toBe(viaClass);
		expect(viaInker).toBe(viaClass);
	});

	it("boot resolves the instance, boots it, and publishes the services/main singleton", async () => {
		const app = buildApp({ defaultLocale: "en", supportedLocales: ["en"] });
		const provider = new RosettaProvider(app);
		provider.register();
		await provider.boot();

		const instance = await app.container.resolve<Rosetta>(Rosetta);
		expect(getI18n()).toBe(instance);
	});

	it("fails loudly when the i18n config block is missing", async () => {
		const app = buildApp(undefined);
		const provider = new RosettaProvider(app);
		provider.register();
		await expect(app.container.resolve<Rosetta>(Rosetta)).rejects.toMatchObject(
			{
				code: "E_ROSETTA_CONFIG_MISSING",
				message: expect.stringMatching(/config\/i18n/),
			},
		);
	});

	it("shutdown resolves before boot", async () => {
		const app = buildApp({ defaultLocale: "en" });
		const provider = new RosettaProvider(app);
		await expect(provider.shutdown()).resolves.toBeUndefined();
	});

	it("boots integrations once and releases owned hooks on shutdown", async () => {
		let eventCount = 0;
		const previousProvider = () => ({
			getMessage: () => "previous",
		});
		const validator: {
			messagesProvider?: (context: never) => unknown;
		} = { messagesProvider: previousProvider };
		const app = buildApp(
			{ defaultLocale: "en", messages: { en: {} } },
			{
				emitter: { emit: () => eventCount++ },
				requestValidator: validator,
			},
		);
		const provider = new RosettaProvider(app);
		provider.register();
		await Promise.all([provider.boot(), provider.boot()]);

		const manager = await app.container.resolve<Rosetta>(Rosetta);
		manager.locale().t("missing");
		expect(eventCount).toBe(1);
		expect(validator.messagesProvider).not.toBe(previousProvider);

		await provider.shutdown();
		expect(getI18n()).toBeUndefined();
		expect(validator.messagesProvider).toBe(previousProvider);
		manager.locale().t("still-missing");
		expect(eventCount).toBe(1);
	});

	it("does not hide failures from registered optional services", async () => {
		const app = buildApp({ defaultLocale: "en" });
		app.container.singleton("emitter", () => {
			throw new Error("emitter initialization failed");
		});
		const provider = new RosettaProvider(app);
		provider.register();
		await expect(provider.boot()).rejects.toThrow(
			"emitter initialization failed",
		);
	});

	it("rolls back owned hooks when an integration fails during boot", async () => {
		let eventCount = 0;
		const previousProvider = () => ({ getMessage: () => "previous" });
		const validator: { messagesProvider?: (context: never) => unknown } = {
			messagesProvider: previousProvider,
		};
		const app = buildApp(
			{ defaultLocale: "en", messages: { en: {} } },
			{
				emitter: { emit: () => eventCount++ },
				requestValidator: validator,
				repl: {
					addMethod() {
						throw new Error("repl binding failed");
					},
				},
			},
		);
		const provider = new RosettaProvider(app);
		provider.register();

		await expect(provider.boot()).rejects.toThrow("repl binding failed");
		expect(validator.messagesProvider).toBe(previousProvider);
		expect(getI18n()).toBeUndefined();

		const manager = await app.container.resolve<Rosetta>(Rosetta);
		manager.locale().t("missing");
		expect(eventCount).toBe(0);
	});

	it("connects optional emitter, request validator, and template services", async () => {
		const events: Array<{ name: string; payload: unknown }> = [];
		const globals = new Map<string, unknown>();
		const validator: { messagesProvider?: (context: never) => unknown } = {};
		const app = buildApp(
			{ defaultLocale: "en", messages: { en: {} } },
			{
				emitter: {
					emit(name: string, payload: unknown) {
						events.push({ name, payload });
					},
				},
				requestValidator: validator,
			},
		);
		app.usingInker = true;
		const provider = new RosettaProvider(app);
		provider.register();
		await provider.boot();

		const manager = await app.container.resolve<Rosetta>(Rosetta);
		manager.locale().t("missing");
		expect(events[0]?.name).toBe("i18n:missing:translation");
		expect(validator.messagesProvider).toBeTypeOf("function");
		// The plugin went to the engine's module singleton, and publishes the
		// globals when the engine runs it.
		expect(enginePlugins).toHaveLength(1);
		const engine = { global: (n: string, v: unknown) => globals.set(n, v) };
		enginePlugins[0]?.(engine);
		expect(globals.get("t")).toBeTypeOf("function");
	});

	it("leaves validation untouched on a request the locale middleware did not run for", async () => {
		const validator: RequestValidatorLike = {};
		const app = buildApp(
			{
				defaultLocale: "en",
				supportedLocales: ["en", "fr"],
				messages: {
					fr: {
						validator: { shared: { messages: { required: "{field} requis" } } },
					},
				},
			},
			{ requestValidator: validator },
		);
		const provider = new RosettaProvider(app);
		provider.register();
		await provider.boot();

		// No ctx.i18n: the validator keeps its own messages, as it would with
		// no i18n installed at all, instead of every validateUsing throwing.
		const bare: I18nHttpContext = {};
		expect(validator.messagesProvider?.(bare)).toBeUndefined();

		const manager = await app.container.resolve<Rosetta>(Rosetta);
		const ctx: I18nHttpContext = {
			request: { header: () => "fr" },
		};
		await new DetectUserLocaleMiddleware(manager).handle(
			ctx,
			async () => undefined,
		);
		const messages = validator.messagesProvider?.(ctx);
		expect(
			messages?.getMessage("The {field} field must be defined", "required", {
				name: "email",
				wildCardPath: "email",
			}),
		).toBe("email requis");
	});

	it("pushes the plugin through the engine module, never the container", async () => {
		// The engine's container token is bound in register() and only
		// resolvable after start(), which every provider's boot() precedes.
		// Resolving it from here made boot order the contract; the module
		// singleton has no lifecycle to get wrong. A binding under that token
		// must therefore be left alone — this one throws if anything touches it.
		const app = buildApp({ defaultLocale: "en", messages: { en: {} } });
		app.container.singleton("inker", () => {
			throw new Error("the container was consulted for the engine");
		});
		app.usingInker = true;
		const provider = new RosettaProvider(app);
		provider.register();
		await provider.boot();
		expect(enginePlugins).toHaveLength(1);
	});

	it("publishes nothing when no template engine is installed", async () => {
		const app = buildApp({ defaultLocale: "en", messages: { en: {} } });
		const provider = new RosettaProvider(app);
		provider.register();
		await provider.boot();
		expect(enginePlugins).toHaveLength(0);
	});

	it("registers the i18n REPL binding and load method", async () => {
		const bindings = new Map<string, unknown>();
		const methods = new Map<string, () => unknown>();
		const app = buildApp(
			{ defaultLocale: "en" },
			{
				repl: {
					addBinding(name: string, value: unknown) {
						bindings.set(name, value);
					},
					addMethod(name: string, callback: () => unknown) {
						methods.set(name, callback);
					},
				},
			},
		);
		const provider = new RosettaProvider(app);
		provider.register();
		await provider.boot();

		const manager = await app.container.resolve<Rosetta>(Rosetta);
		expect(bindings.get("i18n")).toBe(manager);
		expect(methods.get("loadI18n")?.()).toBe(manager);
	});

	describe("with a rootDir", () => {
		let langDir: string;

		beforeEach(() => {
			langDir = mkdtempSync(join(tmpdir(), "rosetta-lang-"));
			mkdirSync(langDir, { recursive: true });
			writeFileSync(
				join(langDir, "en.json"),
				JSON.stringify({ greeting: "Hello {name}" }),
			);
		});

		afterEach(() => {
			rmSync(langDir, { recursive: true, force: true });
		});

		it("appends a FileSystemLoader and loads catalogs from disk on boot", async () => {
			const app = buildApp({
				defaultLocale: "en",
				supportedLocales: ["en"],
				rootDir: langDir,
			});
			const provider = new RosettaProvider(app);
			provider.register();
			await provider.boot();

			const instance = await app.container.resolve<Rosetta>(Rosetta);
			const rendered = instance.locale("en").t("greeting", { name: "Alice" });
			expect(rendered).toBe("Hello Alice");
		});

		async function booted(inDev: boolean) {
			const app: RosettaAppContext = {
				...buildApp({
					defaultLocale: "en",
					supportedLocales: ["en"],
					rootDir: langDir,
				}),
				inDev,
			};
			const provider = new RosettaProvider(app);
			provider.register();
			await provider.boot();
			const instance = await app.container.resolve<Rosetta>(Rosetta);
			const greet = () => instance.locale("en").t("greeting", { name: "A" });
			return { provider, greet };
		}

		const write = (greeting: string) =>
			writeFileSync(join(langDir, "en.json"), JSON.stringify({ greeting }));

		it("reloads the catalogs in place when one changes, in development", async () => {
			const info = vi.spyOn(console, "info").mockImplementation(() => {});
			const { provider, greet } = await booted(true);
			try {
				expect(greet()).toBe("Hello A");
				write("Bonjour {name}");
				await vi.waitFor(() => expect(greet()).toBe("Bonjour A"), {
					timeout: 3000,
				});
				expect(info).toHaveBeenCalledWith("[rosetta] translations reloaded");
			} finally {
				await provider.shutdown();
				info.mockRestore();
			}
		});

		it("keeps the loaded catalogs when a reload fails, and says why", async () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const { provider, greet } = await booted(true);
			try {
				writeFileSync(join(langDir, "en.json"), "{ half written");
				await vi.waitFor(
					() =>
						expect(warn).toHaveBeenCalledWith(
							expect.stringContaining(
								"[rosetta] translations not reloaded, the previous ones stay",
							),
						),
					{ timeout: 3000 },
				);
				expect(greet()).toBe("Hello A");
			} finally {
				await provider.shutdown();
				warn.mockRestore();
			}
		});

		it("watches nothing outside development, nor after shutdown", async () => {
			const settle = () => new Promise((done) => setTimeout(done, 300));
			const production = await booted(false);
			write("Bonjour {name}");
			await settle();
			expect(production.greet()).toBe("Hello A");
			await production.provider.shutdown();

			write("Hello {name}");
			const development = await booted(true);
			await development.provider.shutdown();
			write("Salut {name}");
			await settle();
			expect(development.greet()).toBe("Hello A");
		});

		it("boots without watching when the directory is missing", async () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const app: RosettaAppContext = {
				...buildApp({
					defaultLocale: "en",
					supportedLocales: ["en"],
					rootDir: join(langDir, "absent"),
				}),
				inDev: true,
			};
			const provider = new RosettaProvider(app);
			provider.register();
			try {
				await provider.boot();
				expect(warn).toHaveBeenCalledWith(
					expect.stringContaining("[rosetta] not watching"),
				);
			} finally {
				await provider.shutdown();
				warn.mockRestore();
			}
		});
	});

	it("applies the plugin directly to an engine that only publishes globals", async () => {
		// The other real shape: not a registrar with `use()`, but a live engine.
		// Handing it the plugin to enqueue would silently do nothing, so the
		// provider runs the plugin against it instead.
		const globals = new Map<string, unknown>();
		engineModuleDefault = {
			global: (name: string, value: unknown) => globals.set(name, value),
		};
		const app = buildApp({
			defaultLocale: "en",
			messages: { en: { hi: "Hi" } },
		});
		app.usingInker = true;
		const provider = new RosettaProvider(app);
		provider.register();
		await provider.boot();

		expect(enginePlugins).toHaveLength(0);
		expect(globals.get("t")).toBeTypeOf("function");
	});

	it("leaves an engine it does not recognise alone rather than throwing", async () => {
		// A future engine, or a half-loaded module. Publishing i18n globals is
		// not worth failing the whole application boot over.
		engineModuleDefault = { somethingElse: true };
		const app = buildApp({ defaultLocale: "en", messages: { en: {} } });
		app.usingInker = true;
		const provider = new RosettaProvider(app);
		provider.register();
		await expect(provider.boot()).resolves.toBeUndefined();
		expect(enginePlugins).toHaveLength(0);
	});

	it("does not reach for the engine module when no engine is installed", async () => {
		// `usingInker` unset: the import must not even be attempted.
		engineModuleDefault = undefined;
		const app = buildApp({ defaultLocale: "en", messages: { en: {} } });
		const provider = new RosettaProvider(app);
		provider.register();
		await expect(provider.boot()).resolves.toBeUndefined();
		expect(enginePlugins).toHaveLength(0);
	});

	it("handles a rejection from an emitter that answers a promise", async () => {
		// The emitter contract allows a thenable. An unhandled rejection from a
		// missing-translation notice would take the process down over a
		// bookkeeping event, so the result is awaited and its failure reported
		// (see the next test) rather than left unhandled.
		const app = buildApp(
			{ defaultLocale: "en", messages: { en: {} } },
			{
				emitter: { emit: () => Promise.reject(new Error("listener blew up")) },
			},
		);
		const provider = new RosettaProvider(app);
		provider.register();
		await provider.boot();

		// Watch for the thing this is supposed to prevent, rather than asserting
		// that nothing happened.
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const manager = await app.container.resolve<Rosetta>(Rosetta);
			manager.locale().t("missing");
			// Two turns: one for the rejection, one for Node to decide nobody
			// handled it.
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setImmediate(resolve));
		} finally {
			process.off("unhandledRejection", onUnhandled);
			errors.mockRestore();
		}
		expect(unhandled).toEqual([]);
	});

	it("reports a failing listener instead of dropping it, async or sync", async () => {
		// The same listener failure the emitter-constructor path reports: a
		// broken `i18n:missing:translation` listener must be visible, and a
		// listener that throws synchronously must not escape `t()`.
		for (const emit of [
			() => Promise.reject(new Error("async listener blew up")),
			() => {
				throw new Error("sync listener blew up");
			},
		]) {
			const app = buildApp(
				{ defaultLocale: "en", messages: { en: {} } },
				{ emitter: { emit } },
			);
			const provider = new RosettaProvider(app);
			provider.register();
			await provider.boot();
			const errors = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				const manager = await app.container.resolve<Rosetta>(Rosetta);
				expect(manager.locale().t("missing")).toBe(
					"translation missing: en, missing",
				);
				await new Promise((resolve) => setImmediate(resolve));
				expect(errors).toHaveBeenCalledWith(
					expect.stringMatching(
						/\[rosetta\] 'i18n:missing:translation' listener failed: (async|sync) listener blew up/,
					),
				);
			} finally {
				errors.mockRestore();
				await provider.shutdown();
			}
		}
	});
});
