import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileSystemLoader as BrowserFileSystemLoader } from "../../src/loaders/BrowserFileSystemLoader.js";
import { FileSystemLoader } from "../../src/loaders/FileSystemLoader.js";
import { type MessageTree, Rosetta } from "../../src/Rosetta.js";

describe("rosetta > FileSystemLoader > construction", () => {
	it("refuses to start without a location", () => {
		expect(() => new FileSystemLoader({})).toThrow(
			expect.objectContaining({ code: "E_ROSETTA_INVALID_ARGUMENT" }),
		);
	});

	it("the browser build refuses to read the filesystem", () => {
		expect(() => new BrowserFileSystemLoader({ rootDir: "/" })).toThrow(
			expect.objectContaining({ code: "E_ROSETTA_UNSUPPORTED_RUNTIME" }),
		);
	});
});

describe("rosetta > FileSystemLoader > security", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "rosetta-fs-"));
	});
	afterEach(async () => {
		await fsp.rm(dir, { recursive: true, force: true });
	});

	it("rejects locales with path traversal characters (../)", async () => {
		const loader = new FileSystemLoader({ rootDir: dir });
		expect(await loader.load("../etc/passwd")).toBe(null);
		expect(await loader.load("..%2fescape")).toBe(null);
		expect(await loader.load("/absolute")).toBe(null);
	});

	it("rejects locales with disallowed characters (only IANA BCP 47 shapes pass)", async () => {
		const loader = new FileSystemLoader({ rootDir: dir });
		expect(await loader.load("en_US")).toBe(null); // underscore not allowed
		expect(await loader.load("English")).toBe(null); // > 8 chars in subtag
		expect(await loader.load("e")).toBe(null); // < 2 chars
		expect(await loader.load("evil!")).toBe(null);
	});

	it("accepts BCP 47 shapes: 'en', 'en-US', 'zh-Hant-TW'", async () => {
		await fsp.writeFile(
			path.join(dir, "en.json"),
			JSON.stringify({ hello: "Hello" }),
		);
		await fsp.writeFile(
			path.join(dir, "en-US.json"),
			JSON.stringify({ hello: "Hi" }),
		);
		await fsp.writeFile(
			path.join(dir, "zh-Hant-TW.json"),
			JSON.stringify({ hello: "你好" }),
		);
		const loader = new FileSystemLoader({ rootDir: dir });

		expect(await loader.load("en")).toEqual({ hello: "Hello" });
		expect(await loader.load("en-US")).toEqual({ hello: "Hi" });
		expect(await loader.load("zh-Hant-TW")).toEqual({ hello: "你好" });
	});

	it("does not follow a flat locale symlink outside the language root", async () => {
		const outside = path.join(
			os.tmpdir(),
			`rosetta-outside-${Date.now()}.json`,
		);
		await fsp.writeFile(outside, JSON.stringify({ secret: "outside" }));
		try {
			await fsp.symlink(outside, path.join(dir, "en.json"));
			await expect(
				new FileSystemLoader({ rootDir: dir }).load("en"),
			).rejects.toBeTruthy();
		} finally {
			await fsp.rm(outside, { force: true });
		}
	});

	it("does not follow a locale directory symlink outside the language root", async () => {
		const outside = await fsp.mkdtemp(
			path.join(os.tmpdir(), "rosetta-outside-dir-"),
		);
		await fsp.writeFile(
			path.join(outside, "secret.json"),
			JSON.stringify({ value: "outside" }),
		);
		try {
			await fsp.symlink(outside, path.join(dir, "en"), "dir");
			await expect(
				new FileSystemLoader({ rootDir: dir }).load("en"),
			).rejects.toMatchObject({
				code: "E_ROSETTA_UNSAFE_PATH",
				message: expect.stringMatching(/symbolic link/),
			});
		} finally {
			await fsp.rm(outside, { recursive: true, force: true });
		}
	});
});

describe("rosetta > FileSystemLoader > extension fallback", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "rosetta-fs-"));
	});
	afterEach(async () => {
		await fsp.rm(dir, { recursive: true, force: true });
	});

	it("returns null when no file matches the locale on any supported extension", async () => {
		const loader = new FileSystemLoader({ rootDir: dir });
		expect(await loader.load("missing")).toBe(null);
	});

	it("prefers .json over .yaml when both exist", async () => {
		await fsp.writeFile(
			path.join(dir, "fr.json"),
			JSON.stringify({ source: "json" }),
		);
		await fsp.writeFile(path.join(dir, "fr.yaml"), "source: yaml");
		const loader = new FileSystemLoader({ rootDir: dir });
		expect(await loader.load("fr")).toEqual({ source: "json" });
	});

	it("falls back to .yaml when .json is missing", async () => {
		await fsp.writeFile(path.join(dir, "fr.yaml"), "title: Salut");
		const loader = new FileSystemLoader({ rootDir: dir });
		expect(await loader.load("fr")).toEqual({ title: "Salut" });
	});

	it("falls back to .yml when .json and .yaml are missing", async () => {
		await fsp.writeFile(path.join(dir, "fr.yml"), "title: Salut");
		const loader = new FileSystemLoader({ rootDir: dir });
		expect(await loader.load("fr")).toEqual({ title: "Salut" });
	});

	it("propagates non-ENOENT errors (malformed JSON must NOT be silenced)", async () => {
		await fsp.writeFile(path.join(dir, "broken.json"), "{ not valid json");
		const loader = new FileSystemLoader({ rootDir: dir });
		try {
			await loader.load("broken");
			expect.unreachable("malformed JSON should fail");
		} catch (error) {
			expect((error as Error).stack).toContain("at anonymous (broken.json)");
		}
	});

	it("trims a UTF-8 BOM from JSON catalogs like the Adonis loader", async () => {
		await fsp.writeFile(
			path.join(dir, "fr.json"),
			'\uFEFF{"greeting":"Bonjour"}',
		);
		await expect(
			new FileSystemLoader({ rootDir: dir }).load("fr"),
		).resolves.toEqual({ greeting: "Bonjour" });
	});

	it("flattens JSON arrays to index keys, like inline messages", async () => {
		const catalog: MessageTree = {
			items: ["first", "second"],
			steps: [{ title: "Sign up" }, { title: "Confirm", hint: ["a", "b"] }],
		};
		await fsp.writeFile(path.join(dir, "en.json"), JSON.stringify(catalog));
		const fromDisk = new Rosetta({
			defaultLocale: "en",
			loaders: [new FileSystemLoader({ rootDir: dir })],
		});
		await fromDisk.boot();
		const inline = new Rosetta({
			defaultLocale: "en",
			messages: { en: catalog },
		});
		for (const rosetta of [fromDisk, inline]) {
			expect(rosetta.t("items.0")).toBe("first");
			expect(rosetta.t("items.1")).toBe("second");
			expect(rosetta.t("steps.0.title")).toBe("Sign up");
			expect(rosetta.t("steps.1.hint.1")).toBe("b");
		}
		expect(fromDisk.getTranslationsFor("en")).toEqual(
			inline.getTranslationsFor("en"),
		);
	});

	it("still checks every key and value inside an array", async () => {
		await fsp.writeFile(
			path.join(dir, "fr.json"),
			'{"items": ["ok", {"constructor": "x"}]}',
		);
		await fsp.writeFile(
			path.join(dir, "de.json"),
			'{"items": ["ok", [{"nested": {"deeper": ["fine", null]}}]]}',
		);
		const loader = new FileSystemLoader({ rootDir: dir });
		await expect(loader.load("fr")).rejects.toMatchObject({
			code: "E_ROSETTA_UNSAFE_KEY",
			message: expect.stringMatching(/constructor/),
		});
		await expect(loader.load("de")).resolves.toEqual({
			items: ["ok", [{ nested: { deeper: ["fine", null] } }]],
		});
	});

	it("bounds array nesting like object nesting", async () => {
		let deep: unknown = "leaf";
		for (let i = 0; i < 200; i++) deep = [deep];
		await fsp.writeFile(path.join(dir, "en.json"), JSON.stringify({ deep }));
		await expect(
			new FileSystemLoader({ rootDir: dir }).load("en"),
		).rejects.toMatchObject({
			code: "E_ROSETTA_CATALOG_LIMIT_EXCEEDED",
			message: expect.stringMatching(/nesting levels/),
		});
	});
});

describe("rosetta > FileSystemLoader > nested namespaces", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "rosetta-fs-"));
	});
	afterEach(async () => {
		await fsp.rm(dir, { recursive: true, force: true });
	});

	it("prefixes nested files with their path (locale/ns.json → ns.*)", async () => {
		await fsp.mkdir(path.join(dir, "en", "admin"), { recursive: true });
		await fsp.writeFile(
			path.join(dir, "en", "messages.json"),
			JSON.stringify({ welcome: "Welcome" }),
		);
		await fsp.writeFile(
			path.join(dir, "en", "admin", "users.json"),
			JSON.stringify({ save: "Save" }),
		);
		const loader = new FileSystemLoader({ rootDir: dir });

		expect(await loader.load("en")).toEqual({
			messages: { welcome: "Welcome" },
			admin: { users: { save: "Save" } },
		});
	});

	it("merges the flat file with nested namespaces", async () => {
		await fsp.writeFile(
			path.join(dir, "en.json"),
			JSON.stringify({ hello: "Hi" }),
		);
		await fsp.mkdir(path.join(dir, "en"), { recursive: true });
		await fsp.writeFile(
			path.join(dir, "en", "validation.json"),
			JSON.stringify({ required: "Required" }),
		);
		const loader = new FileSystemLoader({ rootDir: dir });

		expect(await loader.load("en")).toEqual({
			hello: "Hi",
			validation: { required: "Required" },
		});
	});

	it("supports YAML namespace files", async () => {
		await fsp.mkdir(path.join(dir, "fr"), { recursive: true });
		await fsp.writeFile(path.join(dir, "fr", "app.yaml"), "title: Bonjour");
		const loader = new FileSystemLoader({ rootDir: dir });

		expect(await loader.load("fr")).toEqual({ app: { title: "Bonjour" } });
	});
});

describe("rosetta > FileSystemLoader > YAML parser", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "rosetta-fs-"));
	});
	afterEach(async () => {
		await fsp.rm(dir, { recursive: true, force: true });
	});

	async function loadYaml(content: string): Promise<unknown> {
		await fsp.writeFile(path.join(dir, "fr.yaml"), content);
		return new FileSystemLoader({ rootDir: dir }).load("fr");
	}

	it("parses flat string values", async () => {
		expect(await loadYaml("hello: Hello\nbye: Goodbye")).toEqual({
			hello: "Hello",
			bye: "Goodbye",
		});
	});

	it("parses nested keys via indentation", async () => {
		const yaml = `app:\n  title: My App\n  meta:\n    author: hugo`;
		expect(await loadYaml(yaml)).toEqual({
			app: { title: "My App", meta: { author: "hugo" } },
		});
	});

	it("parses double-quoted strings with escape sequences", async () => {
		expect(await loadYaml('msg: "line1\\nline2\\ttab"')).toEqual({
			msg: "line1\nline2\ttab",
		});
	});

	it("parses single-quoted strings with doubled-apostrophe escape", async () => {
		expect(await loadYaml("name: 'O''Brien'")).toEqual({ name: "O'Brien" });
	});

	it("recognises true/false/null/numeric scalars", async () => {
		const yaml = `flag: true\noff: false\nnone: null\ncount: 42\nratio: 3.14`;
		expect(await loadYaml(yaml)).toEqual({
			flag: true,
			off: false,
			none: null,
			count: 42,
			ratio: 3.14,
		});
	});

	it("preserves URL values containing colons (not split as map keys)", async () => {
		const yaml = `url: https://example.com/path`;
		expect(await loadYaml(yaml)).toEqual({
			url: "https://example.com/path",
		});
	});

	it("strips inline comments after whitespace + #", async () => {
		expect(await loadYaml("name: hugo # this is a comment")).toEqual({
			name: "hugo",
		});
	});

	it("preserves hashes inside quoted scalar values", async () => {
		expect(await loadYaml('name: "hello # world" # comment')).toEqual({
			name: "hello # world",
		});
	});

	it("fails closed on unsupported YAML instead of partially loading it", async () => {
		await expect(loadYaml("items: [one, two]")).rejects.toMatchObject({
			code: "E_ROSETTA_INVALID_CATALOG",
			message: expect.stringMatching(/Unsupported YAML/),
		});
		await expect(loadYaml("- sequence item")).rejects.toMatchObject({
			code: "E_ROSETTA_INVALID_CATALOG",
			message: expect.stringMatching(/Unsupported YAML/),
		});
	});

	it("ignores blank lines and full-line comments", async () => {
		const yaml = `# top comment\nname: hugo\n\n# trailing comment`;
		expect(await loadYaml(yaml)).toEqual({ name: "hugo" });
	});

	it("parses block scalar `|` (literal newlines preserved)", async () => {
		const yaml = `desc: |\n  line one\n  line two\n`;
		expect(await loadYaml(yaml)).toEqual({ desc: "line one\nline two\n" });
	});

	it("parses block scalar `>` (folded — newlines become spaces, blank line = paragraph break)", async () => {
		const yaml = `desc: >\n  para one\n  continued\n\n  para two\n`;
		const result = await loadYaml(yaml);
		expect(result).toEqual({ desc: "para one continued\npara two\n" });
	});

	// Expected values are what `yaml` 2.9.0 (the parser of @adonisjs/i18n)
	// returns for the same text.
	it.each([
		[
			"clip keeps one final newline",
			"k: |\n  line1\n  line2\n",
			"line1\nline2\n",
		],
		[
			"folded clip keeps one final newline",
			"k: >\n  line1\n  line2\n",
			"line1 line2\n",
		],
		["keep keeps the trailing empty lines", "k: |+\n  a\n\n", "a\n\n"],
		["keep counts a spaces-only line as empty", "k: >+\n  a\n  \n", "a\n\n"],
		[
			"one empty line folds to one line feed",
			"k: >-\n  line1\n\n  line2\n",
			"line1\nline2",
		],
		[
			"paragraphs fold to one line feed",
			"k: >-\n  para one\n  continues\n\n  para two\n",
			"para one continues\npara two",
		],
		[
			"two empty lines fold to two line feeds",
			"k: >\n  a\n\n\n  b\n",
			"a\n\nb\n",
		],
		[
			"more-indented folded lines keep their breaks",
			"k: >\n  a\n    code\n  b\n",
			"a\n  code\nb\n",
		],
		[
			"more-indented folded paragraph",
			"k: >\n  a\n\n    b\n\n  c\n",
			"a\n\n  b\n\nc\n",
		],
		["a spaces-only line reads as empty", "k: |\n  a\n  \n  b\n", "a\n\nb\n"],
		[
			"extra spaces on an empty line are content",
			"k: |\n  a\n   \n  b\n",
			"a\n \nb\n",
		],
		["a leading empty line", "k: |\n\n  a\n", "\na\n"],
		[
			"an indentation indicator",
			"k: |2\n    indented\n  base\n",
			"  indented\nbase\n",
		],
		["a header comment", "k: | # note\n  a\n", "a\n"],
	])("loads a block scalar as YAML does: %s", async (_name, yaml, value) => {
		expect(await loadYaml(yaml)).toEqual({ k: value });
	});

	it("keeps the trailing empty lines of a `|+` block before the next key", async () => {
		expect(await loadYaml("k: |+\n  a\n\n\nnext: 1\n")).toEqual({
			k: "a\n\n\n",
			next: 1,
		});
	});

	it("ends a nested block scalar at the next sibling key", async () => {
		expect(await loadYaml("a:\n  k: |-\n    x\n  y: 1\n")).toEqual({
			a: { k: "x", y: 1 },
		});
	});

	it.each([
		["k: |foo\n  a\n", /block scalar header/],
		["k: |0\n  a\n", /block scalar header/],
		["k: |\n    \n  a\n", /indentation indicator/],
	])("refuses a block scalar YAML refuses: %j", async (yaml, message) => {
		await expect(loadYaml(yaml)).rejects.toMatchObject({
			code: "E_ROSETTA_INVALID_CATALOG",
			message: expect.stringMatching(message),
		});
	});

	it("parses a mix of nested + scalars + comment in one document", async () => {
		const yaml = `# greetings\nen:\n  hello: Hello\n  bye: Goodbye  # farewell\nfr:\n  hello: Salut`;
		expect(await loadYaml(yaml)).toEqual({
			en: { hello: "Hello", bye: "Goodbye" },
			fr: { hello: "Salut" },
		});
	});

	it("supports quoted keys, exponent numbers, and case-insensitive core scalars", async () => {
		const yaml = `'message.key': Hello\nratio: 1.5e2\nenabled: TRUE\nmissing: ~`;
		expect(await loadYaml(yaml)).toEqual({
			"message.key": "Hello",
			ratio: 150,
			enabled: true,
			missing: null,
		});
	});

	it("rejects duplicate keys and unexpected indentation", async () => {
		await expect(loadYaml("name: first\nname: second")).rejects.toMatchObject({
			code: "E_ROSETTA_DUPLICATE_KEY",
			message: expect.stringMatching(/Duplicate YAML key/),
		});
		await expect(
			loadYaml("name: first\n  nested: invalid"),
		).rejects.toMatchObject({
			code: "E_ROSETTA_INVALID_CATALOG",
			message: expect.stringMatching(/indent/i),
		});
	});
});
