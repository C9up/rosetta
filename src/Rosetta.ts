import {
	E_ROSETTA_CATALOG_LIMIT_EXCEEDED,
	E_ROSETTA_DUPLICATE_KEY,
	E_ROSETTA_INVALID_ARGUMENT,
	E_ROSETTA_UNSAFE_KEY,
} from "./errors.js";
import {
	type CurrencyFormatOptions,
	type DateTimeValue,
	Formatter,
	normalizeLocale,
	type StringNumberFormat,
} from "./formatters/Formatter.js";
import {
	type FormatterFactory,
	IcuFormatter,
	type TranslationsFormatterContract,
} from "./formatters/IcuFormatter.js";
import { getNumberFormatter } from "./formatters/IntlFormatterCache.js";
import { createLocaleStorage } from "./locale-storage.js";

export type TranslationParams = Record<string, unknown>;
export type MessageValue = string | number | boolean | null;
export type MessageTree = {
	[key: string]: MessageValue | MessageTree | MessageTreeList;
};
/** A list in a catalog, flattened to index keys (`items.0`, `items.1`). */
export type MessageTreeList = ReadonlyArray<
	MessageValue | MessageTree | MessageTreeList
>;
export type MessageCatalog = Record<string, string>;
export type Translations = Record<string, MessageCatalog>;

export interface TranslateOptions {
	locale?: string;
	defaultValue?: string;
	/** Pre-resolved fallback used by locale-scoped instances. */
	fallbackLocale?: string;
}

/**
 * Declaration-merging slot for typed translation keys. Empty here; augment it
 * from your app and `t()` starts rejecting unknown keys and checking each
 * message's variables. Generate the augmentation from your catalogs with
 * `generateCatalogTypes` rather than writing it by hand.
 *
 * Same idiom as AdonisJS's `EventsList`:
 *
 * ```ts
 * declare module '@c9up/rosetta' {
 *   interface TranslationKeys {
 *     'messages.greeting': { name: string | number }
 *     'messages.items': { count: number }
 *   }
 * }
 * ```
 */
// biome-ignore lint/suspicious/noEmptyInterface: the empty body IS the contract — consumers augment it, and `keyof` resolving to `never` is what keeps `t()` permissive until they do.
export interface TranslationKeys {}

/**
 * The keys `t()` accepts: every string while {@link TranslationKeys} is
 * un-augmented, the declared keys once it is. The `never` probe is what keeps
 * an un-augmented app compiling exactly as before.
 */
export type TranslationKey = [keyof TranslationKeys] extends [never]
	? string
	: keyof TranslationKeys & string;

/** The variables a given key needs — loose unless that key has been declared. */
export type ParamsFor<K extends string> = K extends keyof TranslationKeys
	? TranslationKeys[K]
	: TranslationParams;

/**
 * The arguments that follow the key in `t()` / `formatMessage()`.
 *
 * Expressed as a tuple rather than overloads so a declared key can make its
 * variables *mandatory*: with overloads, `t(key, fallbackMessage?)` always
 * matches, so omitting the variables of a message that needs them still
 * compiles. AdonisJS types the key as a bare `string`, so it cannot catch this
 * — or a wrong key, or a wrong variable — at all.
 *
 * An undeclared key falls to the loose tuple, which is why an app that has not
 * augmented {@link TranslationKeys} compiles exactly as before.
 */
export type TranslateArgs<K extends string> = K extends keyof TranslationKeys
	? TranslationKeys[K] extends Record<string, never>
		? [fallbackMessage?: string]
		: [
				params: TranslationKeys[K],
				fallbackOrOptions?: string | Omit<TranslateOptions, "locale">,
			]
	: [
			params?: TranslationParams | string,
			fallbackOrOptions?: string | Omit<TranslateOptions, "locale">,
		];

/**
 * Payload passed to `onMissingTranslation`. Mirrors AdonisJS's
 * `i18n:missing:translation` event shape verbatim.
 */
export interface MissingTranslationEventPayload {
	locale: string;
	identifier: string;
	hasFallback: boolean;
}

export type MissingTranslationHandler = (
	payload: MissingTranslationEventPayload,
) => void;

export interface MissingTranslationEmitter {
	emit(
		event: "i18n:missing:translation",
		payload: MissingTranslationEventPayload,
	): unknown;
}

/**
 * Hand a missing translation to an emitter, and report a listener that fails.
 *
 * @internal Shared by the emitter-constructor path and the provider's bridge,
 * so a broken listener is treated the same way whichever one forwarded it.
 *
 * `emit` is called INSIDE the async function, not before it. An emitter's
 * `emit` may be async and reject when a listener fails with no error handler
 * registered — that rejection had nowhere to go, a missing-translation report
 * ending the process over a string that merely fell back. And a listener that
 * throws synchronously becomes the same rejection here instead of escaping
 * `t()`. Either way it is reported, never dropped.
 */
export function emitMissingTranslation(
	emitter: MissingTranslationEmitter,
	payload: MissingTranslationEventPayload,
): void {
	void (async () => emitter.emit("i18n:missing:translation", payload))().catch(
		(error: unknown) => {
			// `console`, not `process.stderr`: this file also runs in the
			// browser, where a Node global would throw inside this handler.
			console.error(
				`[rosetta] 'i18n:missing:translation' listener failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		},
	);
}

export type {
	CurrencyFormatOptions,
	DateTimeValue,
} from "./formatters/Formatter.js";

export interface LocaleResolverInput {
	header?: string | null;
	accepted?: string[];
}

export interface RosettaLoader {
	load(
		locale: string,
	): Promise<MessageTree | MessageCatalog | null | undefined>;
}

export interface TranslationsLoaderContract {
	load(): Promise<Record<string, MessageTree | MessageCatalog>>;
	loadAll?(): Promise<Record<string, MessageTree | MessageCatalog>>;
}

export type Loader = RosettaLoader | TranslationsLoaderContract;
export type LoaderFactory = (config: RosettaOptions) => Loader;

export interface RosettaOptions {
	defaultLocale?: string;
	supportedLocales?: string[];
	fallbackLocale?: string;
	fallbackLocales?: Record<string, string>;
	messages?: Record<string, MessageTree | MessageCatalog>;
	loaders?: Array<Loader | LoaderFactory>;
	formatter?: TranslationsFormatterContract | FormatterFactory;

	/**
	 * Called when `t()` cannot resolve an identifier in the requested
	 * (primary) locale — either it was missing everywhere
	 * (`hasFallback: false`) or resolved through the fallback chain
	 * (`hasFallback: true`). Mirrors AdonisJS's `i18n:missing:translation`
	 * event but stays framework-agnostic: pass a plain callback, or bridge it
	 * to a Ream emitter yourself
	 * (`(p) => emitter.emit('i18n:missing:translation', p)`). No `@adonisjs`
	 * import.
	 */
	onMissingTranslation?: MissingTranslationHandler;

	/**
	 * Controls what `t()` returns when an identifier is missing everywhere.
	 * Mirrors AdonisJS's `config.fallback`. When omitted, `t()` returns the
	 * Adonis-format string `"translation missing: <locale>, <identifier>"`. An
	 * inline `defaultValue` (passed to `t()`) still wins over this.
	 */
	fallback?: (identifier: string, locale: string) => string;
}

export interface BaseI18nConfig {
	defaultLocale: string;
	supportedLocales?: string[];
	fallbackLocales?: Record<string, string>;
	fallback?: (identifier: string, locale: string) => string;
}

export interface I18nManagerConfig extends RosettaOptions {
	defaultLocale: string;
	formatter: FormatterFactory;
	loaders: LoaderFactory[];
}

/**
 * Numeric separators for a resolved locale. Returned by
 * `Rosetta.getNumberFormatData()` so consumers (e.g. `@c9up/atom`'s
 * `Decimal.parseLocale`) can honor Rosetta's `fallbackLocales`
 * chain when extracting group / decimal separators — without
 * importing `@c9up/rosetta` directly (structural typing).
 */
export interface NumberFormatData {
	decimal: string;
	group: string;
	minus: string;
	plusSign: string;
}

const DEFAULT_LOCALE = "en";
const NUMBER_FORMAT_DATA_CACHE_SIZE = 256;

export class RosettaLocale extends Formatter {
	#manager: Rosetta;
	#emitter?: MissingTranslationEmitter;
	fallbackLocale: string;

	constructor(
		manager: Rosetta,
		locale: string,
		emitter?: MissingTranslationEmitter,
	);
	/** AdonisJS-compatible constructor. */
	constructor(
		locale: string,
		emitter: MissingTranslationEmitter,
		manager: Rosetta,
	);
	constructor(
		managerOrLocale: Rosetta | string,
		localeOrEmitter: string | MissingTranslationEmitter,
		emitterOrManager?: MissingTranslationEmitter | Rosetta,
	) {
		// The two overloads, told apart by what each argument IS rather than
		// trusted: a call that matches neither fails here, not on first use.
		let manager: Rosetta;
		let locale: string;
		let emitter: MissingTranslationEmitter | undefined;
		if (typeof managerOrLocale === "string") {
			if (
				typeof localeOrEmitter === "string" ||
				emitterOrManager === undefined ||
				isEmitter(emitterOrManager)
			) {
				throw new E_ROSETTA_INVALID_ARGUMENT([
					"I18n(locale, emitter, manager) expects an emitter and a manager",
				]);
			}
			locale = managerOrLocale;
			emitter = localeOrEmitter;
			manager = emitterOrManager;
		} else {
			if (
				typeof localeOrEmitter !== "string" ||
				(emitterOrManager !== undefined && !isEmitter(emitterOrManager))
			) {
				throw new E_ROSETTA_INVALID_ARGUMENT([
					"RosettaLocale(manager, locale, emitter?) expects a locale string",
				]);
			}
			locale = localeOrEmitter;
			emitter = emitterOrManager;
			manager = managerOrLocale;
		}
		super(locale);
		this.#manager = manager;
		this.#emitter = emitter;
		this.fallbackLocale = this.#manager.getFallbackLocaleFor(this.locale);
	}

	get localeTranslations(): MessageCatalog {
		return this.#manager.getTranslationsFor(this.locale);
	}

	get fallbackTranslations(): MessageCatalog {
		return this.#manager.getTranslationsFor(this.fallbackLocale);
	}

	getLocale(): string {
		return this.locale;
	}

	/** Switch this request-scoped instance in place, matching AdonisJS I18n. */
	override switchLocale(locale: string): void {
		super.switchLocale(locale);
		this.fallbackLocale = this.#manager.getFallbackLocaleFor(this.locale);
	}

	resolveIdentifier(
		identifier: string,
	): { message: string; isFallback: boolean } | null {
		const local = this.localeTranslations[identifier];
		if (local !== undefined) return { message: local, isFallback: false };
		const fallback = this.fallbackTranslations[identifier];
		return fallback !== undefined
			? { message: fallback, isFallback: true }
			: null;
	}

	hasMessage(identifier: string): boolean {
		return this.localeTranslations[identifier] !== undefined;
	}

	hasFallbackMessage(identifier: string): boolean {
		return this.fallbackTranslations[identifier] !== undefined;
	}

	has(key: string): boolean {
		return this.hasMessage(key) || this.hasFallbackMessage(key);
	}

	/**
	 * Translate a key. The second argument is the message's variables, or an
	 * inline fallback message; the third is the fallback, or the Rosetta options
	 * form. Once {@link TranslationKeys} is augmented, a key whose message needs
	 * variables requires them, and a key whose message takes none rejects them.
	 */
	t<K extends TranslationKey>(key: K, ...rest: TranslateArgs<K>): string {
		const [paramsOrFallback, fallbackOrOptions] = rest;
		return this.#translate(key, paramsOrFallback, fallbackOrOptions);
	}

	/**
	 * The untyped body behind `t()` and `formatMessage()`. Both narrow their key
	 * to {@link TranslationKey}, which a consumer's augmentation turns into a
	 * union — so the internal hop between them has to go through a signature
	 * that still accepts a plain string.
	 */
	#translate(
		key: string,
		paramsOrFallback?: TranslationParams | string,
		fallbackOrOptions?: string | Omit<TranslateOptions, "locale">,
	): string {
		const params =
			typeof paramsOrFallback === "string" ? undefined : paramsOrFallback;
		const inlineFallback =
			typeof paramsOrFallback === "string"
				? paramsOrFallback
				: typeof fallbackOrOptions === "string"
					? fallbackOrOptions
					: fallbackOrOptions?.defaultValue;
		if (this.#emitter) {
			const resolved = this.resolveIdentifier(key);
			if (!resolved || resolved.isFallback) {
				emitMissingTranslation(this.#emitter, {
					locale: this.locale,
					identifier: key,
					hasFallback: resolved?.isFallback ?? false,
				});
			}
		}
		return this.#manager.t(key, params, {
			locale: this.locale,
			defaultValue: inlineFallback,
			fallbackLocale: this.fallbackLocale,
		});
	}

	/** AdonisJS's long form of {@link t}, typed identically. */
	formatMessage<K extends TranslationKey>(
		identifier: K,
		...rest: TranslateArgs<K>
	): string {
		const [dataOrFallback, fallbackMessage] = rest;
		return this.#translate(identifier, dataOrFallback, fallbackMessage);
	}

	formatRawMessage(message: string, data?: TranslationParams): string {
		return this.#manager.formatRawMessage(message, this.locale, data);
	}

	createMessagesProvider(prefix = "validator.shared"): I18nMessagesProvider {
		return new I18nMessagesProvider(prefix, this);
	}

	getNumberFormatData(): NumberFormatData {
		return this.#manager.getNumberFormatData(this.locale);
	}

	formatNumberString(
		value: string,
		options?: Intl.NumberFormatOptions,
	): string {
		return this.#manager.formatNumberString(value, options, this.locale);
	}
}

export interface ValidationFieldContext {
	name: string | number;
	wildCardPath: string;
}

/** A messages provider for rune, without a runtime dependency on it. */
export class I18nMessagesProvider {
	readonly #messagesPrefix: string;
	readonly #fieldsPrefix: string;

	readonly #i18n: RosettaLocale;
	constructor(prefix: string, i18n: RosettaLocale) {
		this.#i18n = i18n;
		this.#messagesPrefix = `${prefix}.messages`;
		this.#fieldsPrefix = `${prefix}.fields`;
	}

	/** The messages-provider contract. */
	getMessage(
		defaultMessage: string,
		rule: string,
		field: ValidationFieldContext | string,
		meta?: Record<string, unknown>,
	): string;
	/** Backward-compatible Rosetta 0.1 two-argument form. */
	getMessage(field: string, rule: string): string;
	getMessage(
		defaultMessageOrField: string,
		rule: string,
		field?: ValidationFieldContext | string,
		meta: Record<string, unknown> = {},
	): string {
		const legacy = field === undefined;
		const context: ValidationFieldContext =
			typeof field === "object"
				? field
				: {
						name: field ?? defaultMessageOrField,
						wildCardPath: field ?? defaultMessageOrField,
					};
		const defaultMessage = legacy
			? `${rule} validation failed for {field}`
			: defaultMessageOrField;
		const fieldName = this.translateField(context.name);

		// The metadata is reused in the serialized error, so matching Adonis
		// requires translating these entries in place as well as in the message.
		// Only a field name is translated; anything else a validator put there is
		// left as it came.
		const { otherField, originalField } = meta;
		if (typeof otherField === "string" || typeof otherField === "number") {
			meta.otherField = this.translateField(otherField);
		}
		if (
			typeof originalField === "string" ||
			typeof originalField === "number"
		) {
			meta.originalField = this.translateField(originalField);
		}
		const data = { field: fieldName, ...meta };
		for (const identifier of [
			`${this.#messagesPrefix}.${context.wildCardPath}.${rule}`,
			`${this.#messagesPrefix}.${rule}`,
		]) {
			const message = this.#i18n.resolveIdentifier(identifier);
			if (message) return this.#i18n.formatRawMessage(message.message, data);
		}
		return interpolateValidationMessage(defaultMessage, data);
	}

	translateField(name: string | number): string | number {
		const message = this.#i18n.resolveIdentifier(
			`${this.#fieldsPrefix}.${name}`,
		);
		return message ? this.#i18n.formatRawMessage(message.message) : name;
	}
}

/**
 * Fill the placeholders of a message no catalogue had a translation for.
 *
 * Two spellings, because two authors write these. A translation in a Rosetta
 * catalogue is written by the application and uses `{ field }`. The message
 * that reaches this function instead is the validator's own DEFAULT template,
 * written by the validation package in mustache — `{{ field }}`. Reading only
 * the single-brace form matched the INSIDE of a mustache pair and left the
 * outer braces standing, so an untranslated rule rendered as
 * `The {name} field must have at least {4} characters`.
 */
function interpolateValidationMessage(
	message: string,
	data: Record<string, unknown>,
): string {
	// The mustache alternative comes first so it wins on `{{ x }}`; a regex
	// alternation is ordered, and the single-brace branch would otherwise
	// match the inner half.
	const PLACEHOLDER = /\{\{\s*([\w.]+)\s*\}\}|\{\s*([\w.]+)\s*\}/g;
	return message.replace(
		PLACEHOLDER,
		(placeholder, mustache: string | undefined, brace: string | undefined) => {
			const path = mustache ?? brace;
			if (path === undefined) return placeholder;
			let value: unknown = data;
			for (const segment of path.split(".")) {
				if (
					!value ||
					typeof value !== "object" ||
					!Object.hasOwn(value, segment)
				) {
					return placeholder;
				}
				value = Reflect.get(value, segment);
			}
			return value === null || value === undefined ? "" : String(value);
		},
	);
}

/**
 * Rosetta i18n manager.
 *
 * Framework-agnostic with request-scoped locale instances.
 */
export class Rosetta {
	#messages: Record<string, MessageCatalog> = Object.create(null);
	#initialMessages: Record<string, MessageTree | MessageCatalog>;
	/**
	 * Every catalog registered with {@link loadMessages}, flattened and merged
	 * in call order. Replayed over the loaders on each (re)load: the loaders
	 * are re-read, and what the application registered in code stays on top
	 * of them, as it was before.
	 */
	#runtimeMessages: Record<string, MessageCatalog> = Object.create(null);
	#localeStorage = createLocaleStorage<string>();
	#defaultLocale: string;
	#fallbackLocale: string;
	#fallbackLocales: Record<string, string>;
	/** Normalized → as configured. Lookups are case-insensitive; answers are not. */
	#supportedLocales?: Map<string, string>;
	/** How each known locale is written, keyed by its normalized form. */
	#spellings = new Map<string, string>();
	#loaderEntries: Array<Loader | LoaderFactory>;
	#formatter?: TranslationsFormatterContract;
	#formatterFactory?: FormatterFactory;
	#hasCachedTranslations = false;
	/** The load pass running now, if any. */
	#loadPass?: Promise<void>;
	/** The pass queued to run after it, shared by the requests made meanwhile. */
	#queuedLoadPass?: Promise<void>;
	#numberFormatDataCache: Map<string, NumberFormatData> = new Map();
	#missingTranslationHandlers: MissingTranslationHandler[] = [];
	#fallback?: (identifier: string, locale: string) => string;
	#emitter?: MissingTranslationEmitter;
	readonly config: RosettaOptions;

	constructor(options?: RosettaOptions);
	/** AdonisJS-compatible I18nManager constructor. */
	constructor(emitter: MissingTranslationEmitter, config: I18nManagerConfig);
	constructor(
		optionsOrEmitter: RosettaOptions | MissingTranslationEmitter = {},
		managerConfig?: I18nManagerConfig,
	) {
		let options: RosettaOptions;
		if (managerConfig) {
			if (!isEmitter(optionsOrEmitter)) {
				throw new E_ROSETTA_INVALID_ARGUMENT([
					"I18nManager(emitter, config) expects an emitter",
				]);
			}
			this.#emitter = optionsOrEmitter;
			options = managerConfig;
		} else {
			if (isEmitter(optionsOrEmitter)) {
				throw new E_ROSETTA_INVALID_ARGUMENT([
					"I18nManager(emitter, config) expects a config",
				]);
			}
			options = optionsOrEmitter;
		}
		this.config = options;
		this.#initialMessages = options.messages ?? {};
		this.#defaultLocale = this.#configure(
			options.defaultLocale ?? DEFAULT_LOCALE,
		);
		this.#fallbackLocale = options.fallbackLocale
			? this.#configure(options.fallbackLocale)
			: this.#defaultLocale;
		this.#fallbackLocales = this.#configureFallbackMap(
			options.fallbackLocales ?? {},
		);
		this.#supportedLocales = options.supportedLocales
			? this.#configureList(options.supportedLocales)
			: undefined;
		this.#loaderEntries = options.loaders ?? [];
		const formatter = options.formatter;
		if (typeof formatter === "function") this.#formatterFactory = formatter;
		else this.#formatter = formatter ?? new IcuFormatter();
		if (options.onMissingTranslation) {
			this.#missingTranslationHandlers.push(options.onMissingTranslation);
		}
		this.#fallback = options.fallback;

		// The constructor's messages are the base layer, under the loaders —
		// not the run-time layer `loadMessages` records.
		for (const [locale, catalog] of Object.entries(this.#initialMessages)) {
			this.#learnSpelling(locale);
			mergeMessagesInto(this.#messages, locale, catalog);
		}
	}

	async boot(): Promise<void> {
		await this.loadTranslations();
	}

	/** A request-scoped instance. Its `locale` is the string given, as written. */
	locale(locale = this.defaultLocale): RosettaLocale {
		return new RosettaLocale(this, locale, this.#emitter);
	}

	loadMessages(locale: string, messages: MessageTree | MessageCatalog): this {
		this.#learnSpelling(locale);
		mergeMessagesInto(this.#messages, locale, messages);
		mergeMessagesInto(this.#runtimeMessages, locale, messages);
		return this;
	}

	async loadLocale(locale: string): Promise<this> {
		await this.#loadFromLoaders(normalizeLocale(locale));
		return this;
	}

	setLocale(locale: string): this {
		this.#localeStorage.enterWith(normalizeLocale(locale));
		return this;
	}

	getLocale(): string {
		return this.#spell(this.#localeStorage.getStore() ?? this.#defaultLocale);
	}

	/** Run legacy manager-level helpers inside an isolated locale context. */
	runWithLocale<T>(locale: string, callback: () => T): T {
		return this.#localeStorage.run(normalizeLocale(locale), callback);
	}

	setDefaultLocale(locale: string): this {
		this.#defaultLocale = this.#configure(locale);
		// Invalidate the number-format-data cache: even though the
		// cache is keyed by the *resolved* locale (so most entries
		// stay correct across config changes), an entry produced by
		// the previous "ultimate fallback" path may now mismatch.
		this.#numberFormatDataCache.clear();
		return this;
	}

	getDefaultLocale(): string {
		return this.#spell(this.#defaultLocale);
	}

	setSupportedLocales(locales: string[]): this {
		this.#supportedLocales = this.#configureList(locales);
		return this;
	}

	getSupportedLocales(): string[] | undefined {
		return this.#supportedLocales
			? Array.from(this.#supportedLocales.values())
			: undefined;
	}

	/**
	 * AdonisJS parity: the locales supported by the app. When
	 * `supportedLocales` is not configured, it is inferred from the default
	 * locale, the `fallbackLocales` keys, and every locale whose catalog has
	 * been loaded.
	 */
	supportedLocales(): string[] {
		if (this.#supportedLocales) {
			return Array.from(this.#supportedLocales.values());
		}
		const inferred = new Set<string>([this.#defaultLocale]);
		for (const key of Object.keys(this.#fallbackLocales)) {
			inferred.add(key);
		}
		for (const locale of Object.keys(this.#messages)) {
			inferred.add(locale);
		}
		return Array.from(inferred, (locale) => this.#spell(locale));
	}

	get defaultLocale(): string {
		return this.#spell(this.#defaultLocale);
	}

	get hasCachedTranslations(): boolean {
		return this.#hasCachedTranslations;
	}

	getTranslations(): Record<string, MessageCatalog> {
		return this.#messages;
	}

	getTranslationsFor(locale: string): MessageCatalog {
		return this.#messages[normalizeLocale(locale)] ?? emptyCatalog();
	}

	getFormatter(): TranslationsFormatterContract {
		if (!this.#formatter) {
			this.#formatter =
				this.#formatterFactory?.(this.config) ?? new IcuFormatter();
		}
		return this.#formatter;
	}

	getFallbackLocaleFor(locale: string): string {
		const closest = this.#closestFallbackFor(normalizeLocale(locale));
		if (closest !== undefined) return this.#spell(closest);
		return this.#spell(this.#fallbackLocale || this.#defaultLocale);
	}

	/**
	 * The fallback a locale has of its OWN — the explicit map entry, or the
	 * closest supported locale sharing its language — and not the global one.
	 * Normalized, or undefined when only the global fallback applies.
	 */
	#closestFallbackFor(normalized: string): string | undefined {
		const explicit = this.#fallbackLocales[normalized];
		if (explicit) return explicit;
		let closest:
			| { locale: string; specificity: number; order: number }
			| undefined;
		for (const [order, candidate] of this.supportedLocales().entries()) {
			const candidateLocale = normalizeLocale(candidate);
			if (candidateLocale === normalized) continue;
			const specificity = languageMatchSpecificity(normalized, candidateLocale);
			if (specificity < 0) continue;
			if (
				!closest ||
				specificity > closest.specificity ||
				(specificity === closest.specificity && order < closest.order)
			) {
				closest = { locale: candidateLocale, specificity, order };
			}
		}
		return closest?.locale;
	}

	setOnMissingTranslation(
		handler: MissingTranslationHandler | undefined,
	): this {
		this.#missingTranslationHandlers = handler ? [handler] : [];
		return this;
	}

	onMissingTranslation(handler: MissingTranslationHandler): () => void {
		this.#missingTranslationHandlers.push(handler);
		return () => {
			this.#missingTranslationHandlers =
				this.#missingTranslationHandlers.filter(
					(candidate) => candidate !== handler,
				);
		};
	}

	setFallback(
		fallback: ((identifier: string, locale: string) => string) | undefined,
	): this {
		this.#fallback = fallback;
		return this;
	}

	getFallbackMessage(identifier: string, locale: string): string | undefined {
		return this.#fallback?.(identifier, this.#spell(normalizeLocale(locale)));
	}

	setFallbackLocale(locale: string): this {
		this.#fallbackLocale = this.#configure(locale);
		this.#numberFormatDataCache.clear();
		return this;
	}

	getFallbackLocale(): string {
		return this.#spell(this.#fallbackLocale);
	}

	setFallbackLocales(locales: Record<string, string>): this {
		this.#fallbackLocales = this.#configureFallbackMap(locales);
		this.#numberFormatDataCache.clear();
		return this;
	}

	getFallbackLocales(): Record<string, string> {
		const spelled: Record<string, string> = {};
		for (const [from, to] of Object.entries(this.#fallbackLocales)) {
			spelled[this.#spell(from)] = this.#spell(to);
		}
		return spelled;
	}

	/**
	 * The locale to serve a client, always one this instance supports.
	 *
	 * Each accepted locale is tried in order (with its own fallback), then the
	 * default locale's chain. Without a configured `supportedLocales` the
	 * negotiation runs against the inferred list — never against the client's
	 * own tokens, which would hand `Intl` a value such as `*` to throw on.
	 */
	resolveLocale(input: string | LocaleResolverInput): string {
		const requested =
			typeof input === "string"
				? parseAcceptLanguage(input)
				: (input.accepted ?? parseAcceptLanguage(input.header ?? ""));

		for (const candidate of requested) {
			const normalized = normalizeLocale(candidate);
			// The candidate and its own fallback only. The global fallback is
			// what the request ends on when NO candidate is supported; tried
			// per candidate, it would answer the default locale to a client
			// whose second choice is supported (`de, fr;q=0.5`).
			const own = this.#closestFallbackFor(normalized);
			const supported = this.#pickFirstSupported(
				own === undefined ? [normalized] : [normalized, normalizeLocale(own)],
			);
			if (supported) {
				return this.#spell(supported);
			}
		}

		const fallback = this.#pickFirstSupported(
			this.#localeChainFor(this.#defaultLocale),
		);
		return this.#spell(fallback ?? this.#defaultLocale);
	}

	/**
	 * The best supported locale for a raw `accept-language` string or an array
	 * of preferred languages, or `null` when the client accepts none of them —
	 * AdonisJS's contract, and what makes the `?? defaultLocale` in the locale
	 * middleware the place that decides what to do about it. {@link
	 * resolveLocale} is the always-resolve form.
	 */
	getSupportedLocaleFor(userLanguage: string | string[]): string | null {
		return negotiateLanguage(
			Array.isArray(userLanguage) ? userLanguage.join(",") : userLanguage,
			this.supportedLocales(),
		);
	}

	has(key: string, locale = this.getLocale()): boolean {
		const normalizedLocale = normalizeLocale(locale);
		const chain = this.#localeChainFor(normalizedLocale);
		return chain.some(
			(candidate) => this.#messages[candidate]?.[key] !== undefined,
		);
	}

	t(
		key: string,
		params?: TranslationParams,
		options?: TranslateOptions,
	): string {
		const requestedLocale = normalizeLocale(
			options?.locale ?? this.getLocale(),
		);
		const chain = options?.fallbackLocale
			? uniqueLocales([requestedLocale, options.fallbackLocale])
			: this.#localeChainFor(requestedLocale);
		const status = this.#resolveStatus(key, chain);

		// AdonisJS parity: notify when the primary locale can't resolve the
		// identifier — either missing everywhere (`hasFallback: false`) or found
		// only through the fallback chain (`hasFallback: true`).
		if (status !== "primary") {
			const payload = {
				locale: this.#spell(requestedLocale),
				identifier: key,
				hasFallback: status === "fallback",
			};
			for (const handler of this.#missingTranslationHandlers) handler(payload);
		}

		// Missing everywhere with no inline `defaultValue`: honor the configured
		// `fallback` fn, else return Adonis's `"translation missing: …"` string.
		if (status === "missing" && options?.defaultValue === undefined) {
			const locale = this.#spell(requestedLocale);
			const custom = this.#fallback?.(key, locale);
			if (custom !== undefined) return custom;
			return `translation missing: ${locale}, ${key}`;
		}

		for (const candidate of chain) {
			const message = this.#messages[candidate]?.[key];
			if (message !== undefined) {
				return this.getFormatter().format(message, requestedLocale, params);
			}
		}
		return options?.defaultValue ?? key;
	}

	formatRawMessage(
		message: string,
		locale = this.#defaultLocale,
		data?: TranslationParams,
	): string {
		return this.getFormatter().format(message, normalizeLocale(locale), data);
	}

	/**
	 * Value formatting is implemented once, in {@link Formatter}. These
	 * manager-level wrappers only bind the locale — a `Formatter` holds a single
	 * string and every `Intl.*` object behind it is memoized, so constructing
	 * one per call costs nothing next to the formatting itself.
	 */
	#formatterFor(locale: string): Formatter {
		return new Formatter(locale);
	}

	formatNumber(
		value: string | number | bigint,
		options?: Intl.NumberFormatOptions,
		locale = this.getLocale(),
	): string {
		return this.#formatterFor(locale).formatNumber(value, options);
	}

	formatCurrency(
		value: string | number | bigint,
		options: CurrencyFormatOptions,
		locale?: string,
	): string;
	/** @deprecated Prefer the options-bag form `formatCurrency(value, { currency })`. */
	formatCurrency(
		value: string | number | bigint,
		currency: string,
		options?: Intl.NumberFormatOptions,
		locale?: string,
	): string;
	formatCurrency(
		value: string | number | bigint,
		optionsOrCurrency: string | CurrencyFormatOptions,
		optionsOrLocale?: Intl.NumberFormatOptions | string,
		legacyLocale?: string,
	): string {
		if (typeof optionsOrCurrency === "string") {
			// Legacy positional form: (value, currency, options?, locale?).
			const options =
				typeof optionsOrLocale === "object" ? optionsOrLocale : undefined;
			const locale =
				legacyLocale ??
				(typeof optionsOrLocale === "string" ? optionsOrLocale : undefined) ??
				this.getLocale();
			return this.#formatterFor(locale).formatCurrency(
				value,
				optionsOrCurrency,
				options,
			);
		}
		const locale =
			typeof optionsOrLocale === "string" ? optionsOrLocale : this.getLocale();
		return this.#formatterFor(locale).formatCurrency(value, optionsOrCurrency);
	}

	formatDate(
		value: DateTimeValue,
		options?: Intl.DateTimeFormatOptions,
		locale = this.getLocale(),
	): string {
		return this.#formatterFor(locale).formatDate(value, options);
	}

	formatTime(
		value: DateTimeValue,
		options?: Intl.DateTimeFormatOptions,
		locale = this.getLocale(),
	): string {
		return this.#formatterFor(locale).formatTime(value, options);
	}

	formatRelativeTime(
		value: DateTimeValue,
		unit: Intl.RelativeTimeFormatUnit | "auto",
		options?: Intl.RelativeTimeFormatOptions,
		locale = this.getLocale(),
	): string {
		return this.#formatterFor(locale).formatRelativeTime(value, unit, options);
	}

	formatPlural(
		value: number | string,
		options?: Intl.PluralRulesOptions,
		locale = this.getLocale(),
	): string {
		return this.#formatterFor(locale).formatPlural(value, options);
	}

	formatList(
		list: Iterable<string>,
		options?: Intl.ListFormatOptions,
		locale = this.getLocale(),
	): string {
		return this.#formatterFor(locale).formatList(list, options);
	}

	formatDisplayNames(
		code: string,
		options: Intl.DisplayNamesOptions,
		locale = this.getLocale(),
	): string | undefined {
		return this.#formatterFor(locale).formatDisplayNames(code, options);
	}

	/**
	 * Resolve the numeric separators for `locale`, honoring the
	 * configured `fallbackLocales` chain. Returns the first locale
	 * in the chain that `Intl.NumberFormat` actually supports.
	 *
	 * Cached per resolved locale so the `formatToParts` work runs
	 * once per chain destination.
	 */
	getNumberFormatData(locale: string = this.getLocale()): NumberFormatData {
		const resolved = this.#resolveNumberLocale(locale);
		const cache = this.#numberFormatDataCache;
		const cached = cache.get(resolved);
		if (cached) {
			cache.delete(resolved);
			cache.set(resolved, cached);
			return cached;
		}
		const formatter = getNumberFormatter(resolved);
		const negativeParts = formatter.formatToParts(-12345.6);
		const positiveParts = getNumberFormatter(resolved, {
			signDisplay: "always",
		}).formatToParts(1);
		const data: NumberFormatData = {
			decimal: negativeParts.find((p) => p.type === "decimal")?.value ?? ".",
			group: negativeParts.find((p) => p.type === "group")?.value ?? ",",
			minus: negativeParts.find((p) => p.type === "minusSign")?.value ?? "-",
			plusSign: positiveParts.find((p) => p.type === "plusSign")?.value ?? "+",
		};
		// LRU-bounded like the Intl formatter caches: every well-formed tag
		// (`en-x-…` included) resolves to itself, and apps build locales from
		// user input.
		if (cache.size >= NUMBER_FORMAT_DATA_CACHE_SIZE) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
		cache.set(resolved, data);
		return data;
	}

	/**
	 * Format a string-valued number through `Intl.NumberFormat`'s
	 * string-accepting overload — preserves precision on 18+-digit
	 * values that would otherwise truncate via `Number()`.
	 *
	 * Locale resolution uses the same fallback chain as
	 * `getNumberFormatData`.
	 */
	formatNumberString(
		value: string,
		options?: Intl.NumberFormatOptions,
		locale = this.getLocale(),
	): string {
		const resolved = this.#resolveNumberLocale(locale);
		// Intl formats a numeric string without going through a float, which
		// is the point of this method; the lib types only list numbers.
		const formatter: StringNumberFormat = getNumberFormatter(resolved, options);
		return formatter.format(value);
	}

	#resolveNumberLocale(locale: string): string {
		const chain = this.#localeChainFor(normalizeLocale(locale));
		for (const candidate of chain) {
			const supported = Intl.NumberFormat.supportedLocalesOf([candidate], {
				localeMatcher: "lookup",
			});
			const [best] = supported;
			if (best !== undefined) return best;
		}
		// Last-resort: the configured #defaultLocale itself may not be
		// Intl-supported (e.g. an invented private-use tag). Validate
		// it once so the cache key is always a real Intl locale.
		const defaultSupported = Intl.NumberFormat.supportedLocalesOf(
			[this.#defaultLocale],
			{ localeMatcher: "lookup" },
		);
		const [fallback] = defaultSupported;
		if (fallback !== undefined) return fallback;
		// Truly unresolvable — fall back to "en", which every Intl
		// implementation must support per ECMA-402.
		return "en";
	}

	async loadTranslations(): Promise<void> {
		if (this.#hasCachedTranslations) return;
		// Loading once only needs a pass that has not finished yet: join it
		// rather than race it, so an older read never lands last.
		await (this.#queuedLoadPass ?? this.#loadPass ?? this.#startLoadPass());
	}

	/**
	 * Read every loader again and publish the result. A call made while a
	 * pass runs does not join that pass, which may have read the files before
	 * the change that prompted the call: it waits for one more pass, which
	 * every call made in the meantime shares. A failed pass keeps the
	 * previous catalogs and does not cancel the queued one.
	 */
	reloadTranslations(): Promise<void> {
		if (this.#queuedLoadPass) return this.#queuedLoadPass;
		const running = this.#loadPass;
		if (running === undefined) return this.#startLoadPass();
		const queued = running
			.catch(() => {
				// That pass's error goes to its own callers.
			})
			.then(() => {
				this.#queuedLoadPass = undefined;
				return this.#startLoadPass();
			});
		this.#queuedLoadPass = queued;
		return queued;
	}

	#startLoadPass(): Promise<void> {
		const pass = this.#reloadTranslations().finally(() => {
			if (this.#loadPass === pass) this.#loadPass = undefined;
		});
		this.#loadPass = pass;
		return pass;
	}

	async #reloadTranslations(): Promise<void> {
		const translations: Record<string, MessageCatalog> = Object.create(null);
		for (const [locale, messages] of Object.entries(this.#initialMessages)) {
			mergeMessagesInto(translations, locale, messages);
		}
		const translationsStack = await Promise.all(
			this.#createLoaders().map((loader) => this.#loadAllFromLoader(loader)),
		);
		for (const loadedTranslations of translationsStack) {
			for (const locale of Object.keys(loadedTranslations)) {
				this.#learnSpelling(locale);
			}
			mergeTranslationsInto(translations, loadedTranslations);
		}
		mergeTranslationsInto(translations, this.#runtimeMessages);
		this.#messages = translations;
		this.#hasCachedTranslations = true;
	}

	async #loadFromLoaders(locale: string): Promise<void> {
		const messagesStack = await Promise.all(
			this.#createLoaders().map((loader) =>
				this.#loadLocaleFromLoader(loader, locale),
			),
		);
		const catalogs = messagesStack
			.filter(
				(messages): messages is MessageTree | MessageCatalog =>
					messages !== null && messages !== undefined,
			)
			.map(flattenMessages);
		if (catalogs.length === 0) return;

		const merged = Object.assign(emptyCatalog(), this.#messages[locale]);
		for (const catalog of catalogs) Object.assign(merged, catalog);
		Object.assign(merged, this.#runtimeMessages[locale]);
		this.#messages[locale] = merged;
	}

	#createLoaders(): Loader[] {
		return this.#loaderEntries.map((loader) =>
			typeof loader === "function" ? loader(this.config) : loader,
		);
	}

	async #loadAllFromLoader(
		loader: Loader,
	): Promise<Record<string, MessageTree | MessageCatalog>> {
		if ("loadAll" in loader && loader.loadAll) return loader.loadAll();
		if (!loadsAllLocales(loader)) {
			// A per-locale loader cannot list its locales: ask it for the
			// configured ones, or the default one when none are configured.
			const locales = this.#supportedLocales
				? Array.from(this.#supportedLocales.keys())
				: [this.#defaultLocale];
			const messages = await Promise.all(
				locales.map((locale) => loader.load(locale)),
			);
			const translations: Record<string, MessageTree | MessageCatalog> =
				Object.create(null);
			for (const [index, locale] of locales.entries()) {
				const localeMessages = messages[index];
				if (localeMessages) translations[locale] = localeMessages;
			}
			return translations;
		}
		return (await loader.load()) ?? Object.create(null);
	}

	async #loadLocaleFromLoader(
		loader: Loader,
		locale: string,
	): Promise<MessageTree | MessageCatalog | null | undefined> {
		if ("loadAll" in loader && loader.loadAll) {
			const translations = await loader.loadAll();
			const matchingLocale = Object.keys(translations).find(
				(candidate) => normalizeLocale(candidate) === locale,
			);
			return matchingLocale ? translations[matchingLocale] : undefined;
		}
		if (!loadsAllLocales(loader)) return loader.load(locale);
		// Asked for one locale, an argument-less `load()` answers with that
		// locale's catalog: it would ignore the locale passed anyway.
		return loader.load();
	}

	/**
	 * Classify an identifier's resolution against the locale chain, purely from
	 * the TS-side catalogs (the Rust engine is frozen and doesn't report
	 * hit/miss status). `"primary"` = found in the requested locale;
	 * `"fallback"` = found only later in the chain; `"missing"` = absent
	 * everywhere. Drives the `onMissingTranslation` payload's `hasFallback`.
	 */
	#resolveStatus(
		key: string,
		chain: string[],
	): "primary" | "fallback" | "missing" {
		const [primary, ...rest] = chain;
		if (primary !== undefined && this.#messages[primary]?.[key] !== undefined) {
			return "primary";
		}
		for (const locale of rest) {
			if (this.#messages[locale]?.[key] !== undefined) {
				return "fallback";
			}
		}
		return "missing";
	}

	/**
	 * The first candidate this instance supports.
	 *
	 * Negotiated against the configured list, or — when none is configured —
	 * the list {@link supportedLocales} infers (default locale, fallback map,
	 * loaded catalogs), the same one {@link getSupportedLocaleFor} uses. Never
	 * a candidate that list does not hold: the candidates come from a
	 * client's `Accept-Language`, and a token such as `*` handed back as the
	 * locale reaches `Intl`'s constructors, which throw on it.
	 */
	#pickFirstSupported(candidates: string[]): string | undefined {
		const supported =
			this.#supportedLocales ??
			new Set(this.supportedLocales().map((locale) => normalizeLocale(locale)));
		return candidates.find((candidate) => supported.has(candidate));
	}

	/** Record a configured locale's spelling (it wins over a catalog's) and
	 * return its lookup form. */
	#configure(locale: string): string {
		const normalized = normalizeLocale(locale);
		if (normalized) this.#spellings.set(normalized, locale.trim());
		return normalized;
	}

	#configureList(locales: readonly string[]): Map<string, string> {
		const list = new Map<string, string>();
		for (const locale of locales) {
			const normalized = this.#configure(locale);
			if (normalized && !list.has(normalized)) {
				list.set(normalized, locale.trim());
			}
		}
		return list;
	}

	#configureFallbackMap(map: Record<string, string>): Record<string, string> {
		const normalized: Record<string, string> = Object.create(null);
		for (const [from, to] of Object.entries(map)) {
			normalized[this.#configure(from)] = this.#configure(to);
		}
		return normalized;
	}

	/** A catalog's locale spelling, unless the config already wrote it. */
	#learnSpelling(locale: string): void {
		const normalized = normalizeLocale(locale);
		if (normalized && !this.#spellings.has(normalized)) {
			this.#spellings.set(normalized, locale.trim());
		}
	}

	/** The spelling the application wrote, for a value handed back. */
	#spell(normalized: string): string {
		return this.#spellings.get(normalized) ?? normalized;
	}

	#localeChainFor(locale: string): string[] {
		const chain: string[] = [];
		const visited = new Set<string>();
		const push = (value: string) => {
			const normalized = normalizeLocale(value);
			if (!normalized || visited.has(normalized)) return;
			visited.add(normalized);
			chain.push(normalized);
		};

		push(locale);
		push(this.getFallbackLocaleFor(locale));

		return chain;
	}
}

function uniqueLocales(locales: readonly string[]): string[] {
	return Array.from(new Set(locales.map(normalizeLocale).filter(Boolean)));
}

function parseAcceptLanguage(header: string): string[] {
	return parseLanguagePreferences(header)
		.filter((entry) => entry.quality > 0)
		.map((entry) => entry.locale);
}

interface LanguagePreference {
	locale: string;
	quality: number;
	order: number;
}

/**
 * Parse an `accept-language` header, refusals included.
 *
 * A `q=0` entry has to survive parsing. `en;q=0, *` says "anything but
 * English", and a parser that drops the refused entry leaves the wildcard free
 * to pick English straight back up. {@link negotiateLanguage} is what discards
 * it — after it has had its chance to zero out its own locale.
 */
function parseLanguagePreferences(header: string): LanguagePreference[] {
	return header
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean)
		.map((item, order) => {
			const [localePart, ...rest] = item.split(";");
			let quality = 1;
			for (const part of rest) {
				const trimmed = part.trim();
				if (trimmed.toLowerCase().startsWith("q=")) {
					quality = parseQuality(trimmed.slice(2));
				}
			}
			return { locale: normalizeLocale(localePart ?? ""), quality, order };
		})
		.filter((entry) => entry.locale.length > 0)
		.sort((a, b) => b.quality - a.quality || a.order - b.order);
}

/**
 * A qvalue. Unparsable reads as a refusal; out of range is left alone.
 *
 * Upstream runs the token through `parseFloat` and filters on `q > 0`, so junk
 * becomes NaN and excludes its language exactly as `q=0` does — zero says that
 * in a number the comparisons can handle. A value above 1 is not a qvalue per
 * RFC 9110, but rejecting the entry loses the preference the client shouted
 * loudest, so it is kept and simply outranks the rest, as upstream keeps it.
 */
function parseQuality(raw: string): number {
	const value = Number.parseFloat(raw);
	return Number.isFinite(value) ? value : 0;
}

interface LanguageMatch {
	locale: string;
	quality: number;
	specificity: number;
	requestOrder: number;
	supportedOrder: number;
}

/**
 * Pick the supported locale an `accept-language` header asks for.
 *
 * The order of the two loops is the whole algorithm, and it is not the obvious
 * one: each supported locale first takes its quality from the MOST SPECIFIC
 * header entry that matches it, and only then are the locales ranked against
 * one another. Ranking every (entry, locale) pair by quality instead lets
 * `*;q=0.9` outbid the `en;q=0.1` written right beside it — and turns
 * `en;q=0`, which is a refusal, into English served to a client that asked for
 * anything else.
 */
function negotiateLanguage(
	header: string,
	supportedLocales: readonly string[],
): string | null {
	const requested = parseLanguagePreferences(header);
	let best: LanguageMatch | undefined;

	for (const [supportedOrder, original] of supportedLocales.entries()) {
		const normalized = normalizeLocale(original);
		let chosen:
			| { quality: number; specificity: number; order: number }
			| undefined;
		for (const entry of requested) {
			const specificity = languageMatchSpecificity(entry.locale, normalized);
			if (specificity < 0) continue;
			if (
				!chosen ||
				specificity > chosen.specificity ||
				(specificity === chosen.specificity && entry.quality > chosen.quality)
			) {
				chosen = { quality: entry.quality, specificity, order: entry.order };
			}
		}
		// Nothing matched, or what matched most precisely was a refusal.
		if (chosen === undefined || chosen.quality <= 0) continue;
		const match: LanguageMatch = {
			locale: original,
			quality: chosen.quality,
			specificity: chosen.specificity,
			requestOrder: chosen.order,
			supportedOrder,
		};
		if (!best || compareLanguageMatches(match, best) > 0) best = match;
	}
	return best?.locale ?? null;
}

/**
 * How well a header entry matches a supported locale, on upstream's scale:
 * exact, then the header being the more specific of the two (`en-GB` asked,
 * `en` offered), then the offer being the more specific one (`en` asked,
 * `en-GB` offered), then the `*` wildcard. `-1` is no match.
 *
 * The two middle tiers are deliberately not the same rank. Answering `en-GB`
 * with `en` hands back the language the client named; answering `en` with
 * `en-GB` guesses at a region it never mentioned.
 */
function languageMatchSpecificity(
	requested: string,
	supported: string,
): number {
	if (requested === "*") return 0;
	if (requested === supported) return 4;
	if (requested.startsWith(`${supported}-`)) return 2;
	if (supported.startsWith(`${requested}-`)) return 1;
	return -1;
}

function compareLanguageMatches(
	left: LanguageMatch,
	right: LanguageMatch,
): number {
	return (
		left.quality - right.quality ||
		left.specificity - right.specificity ||
		right.requestOrder - left.requestOrder ||
		right.supportedOrder - left.supportedOrder
	);
}

/**
 * A catalog is a lookup table for keys the application chose, so it must not
 * also answer for the ones every object inherits.
 *
 * Without this, `has("toString")` is true in a locale with no catalog at all,
 * and `resolveIdentifier("valueOf")` hands back a native function through a
 * signature that promises a string. Upstream builds its catalogs out of plain
 * object literals and has the same hole; the ICU parser in this package
 * already closes it on its own option maps, and this is the same fix one layer
 * up.
 */
function emptyCatalog(): MessageCatalog {
	const catalog: MessageCatalog = Object.create(null);
	return catalog;
}

/** An Adonis-style emitter, told apart from a manager or a config by `emit`. */
function isEmitter(value: unknown): value is MissingTranslationEmitter {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "emit") === "function"
	);
}

/**
 * A loader that returns every locale from one `load()`, as opposed to one
 * locale per call. Told apart by arity, the only thing that differs at run
 * time.
 */
function loadsAllLocales(loader: Loader): loader is TranslationsLoaderContract {
	return loader.load.length === 0;
}

function flattenMessages(
	messages: MessageTree | MessageCatalog,
): MessageCatalog {
	const out = emptyCatalog();
	walkFlatten("", messages, out, 0, { keys: 0 });
	return out;
}

const MAX_CATALOG_DEPTH = 100;
const MAX_CATALOG_KEYS = 100_000;

function walkFlatten(
	prefix: string,
	value: MessageTree | MessageCatalog | MessageTreeList | MessageValue,
	out: MessageCatalog,
	depth: number,
	state: { keys: number },
): void {
	if (depth > MAX_CATALOG_DEPTH) {
		throw new E_ROSETTA_CATALOG_LIMIT_EXCEEDED([
			"catalog",
			`${MAX_CATALOG_DEPTH} nesting levels`,
		]);
	}
	if (typeof value === "string") {
		setFlattenedMessage(out, prefix, value);
		return;
	}
	if (typeof value === "number" || typeof value === "boolean") {
		setFlattenedMessage(out, prefix, String(value));
		return;
	}
	if (value === null || value === undefined) {
		return;
	}

	for (const [key, child] of Object.entries(value)) {
		state.keys += 1;
		if (state.keys > MAX_CATALOG_KEYS) {
			throw new E_ROSETTA_CATALOG_LIMIT_EXCEEDED([
				"catalog",
				`the ${MAX_CATALOG_KEYS} key limit`,
			]);
		}
		assertSafeMessageKey(key);
		const next = prefix ? `${prefix}.${key}` : key;
		walkFlatten(next, child, out, depth + 1, state);
	}
}

function setFlattenedMessage(
	out: MessageCatalog,
	identifier: string,
	message: string,
): void {
	if (Object.hasOwn(out, identifier)) {
		throw new E_ROSETTA_DUPLICATE_KEY(["flattened translation", identifier]);
	}
	out[identifier] = message;
}

const DANGEROUS_MESSAGE_KEYS = new Set([
	"__proto__",
	"prototype",
	"constructor",
]);

function assertSafeMessageKey(key: string): void {
	if (DANGEROUS_MESSAGE_KEYS.has(key)) {
		throw new E_ROSETTA_UNSAFE_KEY(["translation", key]);
	}
}

function mergeMessagesInto(
	target: Record<string, MessageCatalog>,
	locale: string,
	messages: MessageTree | MessageCatalog,
): void {
	const normalizedLocale = normalizeLocale(locale);
	target[normalizedLocale] = Object.assign(
		emptyCatalog(),
		target[normalizedLocale],
		flattenMessages(messages),
	);
}

function mergeTranslationsInto(
	target: Record<string, MessageCatalog>,
	translations: Record<string, MessageTree | MessageCatalog>,
): void {
	for (const [locale, messages] of Object.entries(translations)) {
		mergeMessagesInto(target, locale, messages);
	}
}
