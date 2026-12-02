/**
 * Default `Rosetta` singleton — mirror of Adonis's
 * `import i18n from '@adonisjs/i18n/services/main'` shape.
 *
 *   import i18n from '@c9up/rosetta/services/main'
 *
 *   const locale = i18n.locale(i18n.resolveLocale({ header: req.headers['accept-language'] }))
 *   locale.t('greeting', { name: user.name })
 *
 * Populated by `RosettaProvider.boot()` or by the app directly through
 * `setI18n(myRosetta)` when the i18n config has to be built outside
 * the provider flow.
 */

import { E_ROSETTA_NOT_BOOTED } from "../errors.js";
import type { Rosetta } from "../Rosetta.js";

let instance: Rosetta | undefined;

/** @internal Bind the singleton (called by RosettaProvider or the app). */
export function setI18n(value: Rosetta): void {
	instance = value;
}

/** @internal Read the singleton (or `undefined` pre-boot). */
export function getI18n(): Rosetta | undefined {
	return instance;
}

/** @internal Clear a provider-owned singleton during application shutdown. */
export function clearI18n(value?: Rosetta): void {
	if (value === undefined || instance === value) instance = undefined;
}

// The target is never read through — every trap forwards to `instance`.
const target: Rosetta = Object.create(null);

/** What the accessor reads as while nothing is bound. */
const UNBOOTED = "[rosetta i18n: not booted]";

/**
 * The conversions a log line, a template string or a serializer runs on any
 * value it is handed. They come from `Object.prototype`, not from Rosetta, so
 * before boot they answer for the accessor itself instead of reporting: a
 * `logger.info({ i18n })` or a `${i18n}` must not crash the code that logs.
 * Once an instance is bound, they are the instance's own.
 */
function unbootedConversion(
	prop: string,
	receiver: unknown,
): (() => unknown) | undefined {
	switch (prop) {
		case "toString":
		case "toJSON":
		case "inspect":
			return () => UNBOOTED;
		case "valueOf":
			// `Object.prototype.valueOf` answers the object itself.
			return () => receiver;
		default:
			return undefined;
	}
}

const i18n: Rosetta = new Proxy(target, {
	get(_target, prop, receiver) {
		// A module loader inspects what it imports before anyone uses it: it
		// reads `then` to decide whether the value is thenable, and various
		// symbols for interop and formatting. They are not members of Rosetta, so
		// answer undefined and let a genuine access be the one that reports.
		// Same guard list as ream's `createServiceProxy`.
		if (typeof prop === "symbol" || prop === "then") {
			return undefined;
		}
		if (!instance) {
			const conversion = unbootedConversion(prop, receiver);
			if (conversion !== undefined) return conversion;
			throw new E_ROSETTA_NOT_BOOTED();
		}
		const value = Reflect.get(instance, prop, instance);
		return typeof value === "function" ? value.bind(instance) : value;
	},
});

export default i18n;
