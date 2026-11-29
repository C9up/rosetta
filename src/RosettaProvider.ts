import { type FSWatcher, watch } from "node:fs";
import { E_ROSETTA_CONFIG_MISSING } from "./errors.js";
import "./augmentations.js";
import { FileSystemLoader } from "./loaders/FileSystemLoader.js";
import DetectUserLocaleMiddleware, {
	type RequestValidatorLike,
} from "./middleware.js";
import { inkerPluginI18n } from "./plugins/inker.js";
import {
	emitMissingTranslation,
	Rosetta,
	type RosettaOptions,
} from "./Rosetta.js";
import { type I18nReplLike, registerReplBindings } from "./repl.js";
import { clearI18n, setI18n } from "./services/main.js";

/**
 * Duck-typed host context — rosetta stays publishable without
 * importing `@c9up/ream`. Any framework that exposes a Container + a
 * config store satisfies the contract.
 */
interface RosettaContainer {
	singleton(token: unknown, factory: () => unknown): void;
	resolve<T = unknown>(token: unknown): Promise<T>;
	has?(token: unknown): boolean;
}
interface RosettaConfigStore {
	get<T = unknown>(key: string): T | undefined;
}
export interface RosettaAppContext {
	container: RosettaContainer;
	config: RosettaConfigStore;
	/**
	 * Whether a template engine is installed. Set by `InkerProvider`'s
	 * constructor, so it is already true when this provider boots. Optional: a
	 * host without one simply never publishes the i18n globals.
	 */
	usingInker?: boolean;
	/**
	 * Whether the application runs in development (ream's `app.inDev`). Then
	 * the catalogs of `rootDir` are reloaded when a file in it changes.
	 */
	inDev?: boolean;
}

/** Saves come in bursts (write, rename, touch): one reload per burst. */
const RELOAD_DEBOUNCE_MS = 50;

export interface RosettaProviderConfig extends RosettaOptions {
	/**
	 * If set, a `FileSystemLoader` reading from this directory is
	 * appended to `options.loaders`. Most apps only need this and the
	 * `supportedLocales` list — the provider's `boot()` calls
	 * `rosetta.boot()` so catalogs are warm before the first request.
	 */
	rootDir?: string;
}

/**
 * RosettaProvider — registers a shared `Rosetta` instance under
 * `Rosetta` + `"i18n"` tokens, then awaits its boot so the configured
 * locale catalogs are loaded by the time the first request lands.
 *
 *   // reamrc.ts
 *   providers: [() => import('@c9up/rosetta/provider')]
 *
 *   // config/i18n.ts
 *   import { resolve } from 'node:path'
 *   export default {
 *     defaultLocale: 'en',
 *     supportedLocales: ['en', 'fr'],
 *     rootDir: resolve('./resources/lang'),
 *   }
 *
 *   // anywhere
 *   import i18n from '@c9up/rosetta/services/main'
 *   const t = i18n.locale('fr').t('greeting', { name: 'Alice' })
 */
/** All rosetta needs of a template engine: a way to publish a global. */
interface TemplateEngineLike {
	global(name: string, value: unknown): void;
}

/** An engine that takes plugins instead — it publishes the globals itself. */
interface PluggableEngine {
	use(plugin: (engine: TemplateEngineLike) => void): void;
}

function isPluggable(value: unknown): value is PluggableEngine {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "use") === "function"
	);
}

function publishesGlobals(value: unknown): value is TemplateEngineLike {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "global") === "function"
	);
}

export default class RosettaProvider {
	#booted = false;
	#bootPromise?: Promise<void>;
	#rosetta?: Rosetta;
	#unsubscribeMissing?: () => void;
	#validator?: RequestValidatorLike;
	#previousMessagesProvider?: RequestValidatorLike["messagesProvider"];
	#rootDir?: string;
	#watcher?: FSWatcher;
	#reloadTimer?: ReturnType<typeof setTimeout>;

	constructor(protected app: RosettaAppContext) {}

	register(): void {
		this.app.container.singleton(Rosetta, async () => {
			const configured = this.app.config.get<
				RosettaProviderConfig & {
					resolver?(app: unknown): Promise<RosettaProviderConfig>;
				}
			>("i18n");
			if (!configured) {
				throw new E_ROSETTA_CONFIG_MISSING();
			}
			const config = configured.resolver
				? await configured.resolver(this.app)
				: configured;
			const options: RosettaOptions = { ...config };
			if (config?.rootDir) {
				this.#rootDir = config.rootDir;
				const fsLoader = new FileSystemLoader({ rootDir: config.rootDir });
				options.loaders = [...(options.loaders ?? []), fsLoader];
			}
			return new Rosetta(options);
		});
		// Namespaced by the package that owns it, the way upstream namespaces
		// `lucid.db`, `auth.manager` and `drive.manager` by theirs. The bare
		// token stays bound beside it: it is what every existing
		// `container.make(...)` asks for, and a token is not worth breaking an
		// application over.
		this.app.container.singleton("rosetta.i18n", async () =>
			this.app.container.resolve<Rosetta>(Rosetta),
		);
		this.app.container.singleton("i18n", async () =>
			this.app.container.resolve<Rosetta>(Rosetta),
		);
		// Inker resolves Rosetta structurally through these string tokens so it
		// can remain an optional peer without importing this package at runtime.
		this.app.container.singleton("rosetta", async () =>
			this.app.container.resolve<Rosetta>(Rosetta),
		);
	}

	async boot(): Promise<void> {
		if (this.#booted) return;
		if (this.#bootPromise) return this.#bootPromise;
		this.#bootPromise = this.#boot();
		try {
			await this.#bootPromise;
		} finally {
			this.#bootPromise = undefined;
		}
	}

	async #boot(): Promise<void> {
		const rosetta = await this.app.container.resolve<Rosetta>(Rosetta);
		await rosetta.boot();
		try {
			const emitter = await this.#resolveOptional<{
				emit(name: string, payload: unknown): unknown;
			}>("emitter");
			if (emitter) {
				this.#unsubscribeMissing = rosetta.onMissingTranslation((payload) =>
					emitMissingTranslation(emitter, payload),
				);
			}
			const validator =
				await this.#resolveOptional<RequestValidatorLike>("requestValidator");
			if (validator) {
				this.#validator = validator;
				this.#previousMessagesProvider = validator.messagesProvider;
				DetectUserLocaleMiddleware.registerMessagesProvider(validator);
			}
			await this.#installTemplatePlugin(rosetta);
			const repl = await this.#resolveOptional<I18nReplLike>("repl");
			if (repl) registerReplBindings(repl, rosetta);
			setI18n(rosetta);
			this.#rosetta = rosetta;
			this.#watchCatalogs(rosetta);
			this.#booted = true;
		} catch (error) {
			this.#releaseOwnedHooks();
			clearI18n(rosetta);
			throw error;
		}
	}

	async shutdown(): Promise<void> {
		if (this.#bootPromise) await this.#bootPromise;
		this.#releaseOwnedHooks();
		clearI18n(this.#rosetta);
		this.#rosetta = undefined;
		this.#booted = false;
	}

	/**
	 * In development, reload the catalogs of `rootDir` when one changes, in
	 * place: the next `t()` reads the new text, and the server keeps running.
	 *
	 * NAMED DEVIATION — upstream loads translations once, at boot, and its
	 * starter declares them `reloadServer: false`: an edited catalog changes
	 * nothing until the server is restarted by hand. A catalog is data, not
	 * code, so reloading it is safe where swapping a module is not; and a
	 * reload that fails (a file saved half-written, a key refused) keeps the
	 * catalogs that were loaded and says why.
	 */
	#watchCatalogs(rosetta: Rosetta): void {
		const rootDir = this.#rootDir;
		if (this.app.inDev !== true || rootDir === undefined) return;
		try {
			this.#watcher = watch(rootDir, { recursive: true }, () => {
				clearTimeout(this.#reloadTimer);
				this.#reloadTimer = setTimeout(() => {
					rosetta.reloadTranslations().then(
						() => console.info("[rosetta] translations reloaded"),
						(error: unknown) =>
							console.warn(
								`[rosetta] translations not reloaded, the previous ones stay: ${error instanceof Error ? error.message : String(error)}`,
							),
					);
				}, RELOAD_DEBOUNCE_MS);
			});
		} catch (error) {
			// A directory that does not exist yet has nothing to watch: the
			// catalogs load as they always did, and a restart picks it up.
			console.warn(
				`[rosetta] not watching ${rootDir} for changes: ${error instanceof Error ? error.message : String(error)}`,
			);
			return;
		}
		// Never what keeps a process alive, and a watcher error is not a crash.
		this.#watcher.unref();
		this.#watcher.on("error", () => this.#stopWatching());
	}

	#stopWatching(): void {
		clearTimeout(this.#reloadTimer);
		this.#reloadTimer = undefined;
		this.#watcher?.close();
		this.#watcher = undefined;
	}

	#releaseOwnedHooks(): void {
		this.#stopWatching();
		this.#unsubscribeMissing?.();
		this.#unsubscribeMissing = undefined;
		if (this.#validator) {
			this.#validator.messagesProvider = this.#previousMessagesProvider;
		}
		this.#validator = undefined;
		this.#previousMessagesProvider = undefined;
	}

	/**
	 * Publish the i18n globals into the template engine.
	 *
	 * Through the engine package's MODULE SINGLETON, guarded by the host's
	 * `usingInker` flag — never through the container. Upstream's i18n provider
	 * does exactly this, and the reason shows up as a lifecycle knot the moment
	 * you do it the other way: the engine's container token is bound in
	 * `register()` and only resolvable after `start()`, which every provider's
	 * `boot()` precedes. Resolving it from here either threw or forced the
	 * engine to be built before its own peers were wired, and boot order became
	 * the contract. The singleton has no lifecycle to get wrong — its `use()`
	 * enqueues, and the plugin runs just before the first render.
	 *
	 * inker is an OPTIONAL peer, so the import has to be dynamic and the flag
	 * has to be checked first: an app without a template engine never reaches
	 * the import. What comes back is narrowed by a guard rather than trusted,
	 * the way this provider treats every other peer — it knows them by shape.
	 */
	async #installTemplatePlugin(rosetta: Rosetta): Promise<void> {
		if (this.app.usingInker !== true) return;

		// The specifier is built rather than written inline, the same way ream's
		// quasar bridge does it, and for the same reason: this package declares
		// ZERO runtime dependencies and `scripts/verify-package.mjs` proves it by
		// refusing to publish when an optional peer appears in the emitted
		// JavaScript. A literal `import("@c9up/inker")` is exactly that, and it
		// also makes a bundler try to resolve inker at build time for an
		// application that never installed it. Computed, it stays invisible to
		// static analysis and runs only behind the flag above.
		const specifier = "@c9up/inker";
		const module: unknown = await import(/* @vite-ignore */ specifier);
		const engine =
			typeof module === "object" && module !== null
				? Reflect.get(module, "default")
				: undefined;
		const plugin = inkerPluginI18n(rosetta);
		if (isPluggable(engine)) engine.use(plugin);
		else if (publishesGlobals(engine)) plugin(engine);
	}

	async #resolveOptional<T>(token: unknown): Promise<T | undefined> {
		if (this.app.container.has && !this.app.container.has(token))
			return undefined;
		try {
			return await this.app.container.resolve<T>(token);
		} catch (error) {
			if (this.app.container.has?.(token)) throw error;
			return undefined;
		}
	}
}
