import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { Rosetta } from "../../src/Rosetta.js";
import i18n, { getI18n, setI18n } from "../../src/services/main.js";

describe("rosetta > services/main singleton", () => {
	it("throws when the proxy is accessed before setI18n binds an instance", () => {
		// Module-level state: if a prior test in this file already bound an
		// instance the throw won't fire, so this case runs FIRST and the
		// setI18n tests follow.
		expect(getI18n()).toBeUndefined();
		expect(() => i18n.locale("en")).toThrow(
			expect.objectContaining({
				code: "E_ROSETTA_NOT_BOOTED",
				message: expect.stringMatching(/accessed before/),
			}),
		);
	});

	it("answers then and symbols pre-boot, so a loader can inspect it", async () => {
		expect(getI18n()).toBeUndefined();
		// Resolving a promise with it reads `then`; it must not look thenable.
		await expect(Promise.resolve(i18n)).resolves.toBe(i18n);
		// Logging it inspects symbols (and the target), never a member.
		expect(() => inspect(i18n)).not.toThrow();
		expect(Reflect.get(i18n, Symbol.toPrimitive)).toBeUndefined();
		expect(Reflect.get(i18n, Symbol.iterator)).toBeUndefined();
		// A real member read too early still reports.
		expect(() => i18n.defaultLocale).toThrow(
			expect.objectContaining({
				code: "E_ROSETTA_NOT_BOOTED",
				message: expect.stringMatching(/accessed before/),
			}),
		);
	});

	it("converts to a string, a primitive and JSON pre-boot without throwing", () => {
		expect(getI18n()).toBeUndefined();
		const unbooted = "[rosetta i18n: not booted]";
		// String() and a template literal read `toString`.
		expect(String(i18n)).toBe(unbooted);
		expect(`${i18n}`).toBe(unbooted);
		// A default-hint conversion reads `valueOf` first, which answers the
		// object itself as `Object.prototype.valueOf` does, then `toString`.
		expect(i18n.valueOf()).toBe(i18n);
		expect(i18n.toString()).toBe(unbooted);
		// A serializer (a JSON logger) reads `toJSON`.
		expect(JSON.stringify({ i18n })).toBe(JSON.stringify({ i18n: unbooted }));
		expect(inspect(i18n)).toBeTypeOf("string");
		const legacyInspect: unknown = Reflect.get(i18n, "inspect");
		expect(typeof legacyInspect === "function" && legacyInspect()).toBe(
			unbooted,
		);
		// The conversions do not open the door to real members.
		expect(() => i18n.locale("en")).toThrow(
			expect.objectContaining({ code: "E_ROSETTA_NOT_BOOTED" }),
		);
		expect(() => i18n.resolveLocale({})).toThrow(
			expect.objectContaining({ code: "E_ROSETTA_NOT_BOOTED" }),
		);
	});

	it("getI18n returns undefined pre-boot", () => {
		// Still unbound at this point (the throw test above didn't bind).
		expect(getI18n()).toBeUndefined();
	});

	it("setI18n binds the instance and the proxy delegates to it", () => {
		const rosetta = new Rosetta({ defaultLocale: "en" });
		setI18n(rosetta);

		expect(getI18n()).toBe(rosetta);
		// Proxy now resolves real methods bound to the instance.
		const locale = i18n.locale("en");
		expect(locale).toBeDefined();
		expect(typeof locale.t).toBe("function");
	});

	it("proxy binds methods to the backing instance (no `this` loss)", () => {
		const rosetta = new Rosetta({
			defaultLocale: "en",
			messages: { en: { greeting: "Hello" } },
		});
		setI18n(rosetta);

		// Destructure a method off the proxy — the bind() in the getter
		// must keep it pointed at the real instance.
		const { locale } = i18n;
		const t = locale("en").t("greeting");
		expect(t).toBe("Hello");
	});

	it("once bound, string conversion is the instance's own", () => {
		const rosetta = new Rosetta({ defaultLocale: "en" });
		setI18n(rosetta);

		expect(String(i18n)).toBe(String(rosetta));
		expect(String(i18n)).not.toMatch(/not booted/);
		expect(i18n.valueOf()).toBe(rosetta);
	});
});
