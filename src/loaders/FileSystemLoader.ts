import { constants as fsConstants } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	E_ROSETTA_CATALOG_LIMIT_EXCEEDED,
	E_ROSETTA_DUPLICATE_KEY,
	E_ROSETTA_INTERNAL,
	E_ROSETTA_INVALID_ARGUMENT,
	E_ROSETTA_INVALID_CATALOG,
	E_ROSETTA_INVALID_PATH,
	E_ROSETTA_UNSAFE_KEY,
	E_ROSETTA_UNSAFE_PATH,
} from "../errors.js";
import type { MessageCatalog, MessageTree, RosettaLoader } from "../Rosetta.js";

const SAFE_LOCALE_PATTERN = /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/;
const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_CATALOG_BYTES = 16 * 1024 * 1024;
const MAX_CATALOG_DEPTH = 100;
const MAX_CATALOG_KEYS = 100_000;

export interface FileSystemLoaderOptions {
	rootDir?: string;
	/** AdonisJS-compatible alias. */
	location?: string | URL;
}

export type FsLoaderOptions = FileSystemLoaderOptions;

export class FileSystemLoader implements RosettaLoader {
	#rootDir: string;

	constructor(options: FileSystemLoaderOptions) {
		const location = options.rootDir ?? options.location;
		if (!location) {
			throw new E_ROSETTA_INVALID_ARGUMENT([
				"FileSystemLoader requires 'location' or 'rootDir'",
			]);
		}
		this.#rootDir =
			location instanceof URL ? fileURLToPath(location) : location;
	}

	async load(): Promise<Record<string, MessageTree | MessageCatalog>>;
	async load(locale: string): Promise<MessageTree | MessageCatalog | null>;
	async load(
		locale?: string,
	): Promise<
		| MessageTree
		| MessageCatalog
		| Record<string, MessageTree | MessageCatalog>
		| null
	> {
		if (locale === undefined) return this.loadAll();
		return this.#loadLocale(locale);
	}

	async loadAll(): Promise<Record<string, MessageTree | MessageCatalog>> {
		const translations: Record<string, MessageTree | MessageCatalog> = {};
		let entries: import("node:fs").Dirent[];
		try {
			entries = await fsp.readdir(this.#rootDir, { withFileTypes: true });
		} catch (error) {
			if (errorCode(error) === "ENOENT") return translations;
			throw error;
		}
		entries.sort(compareDirectoryEntries);
		const locales = new Map<string, string>();
		for (const entry of entries) {
			const extension = path.extname(entry.name).toLowerCase();
			const candidate = entry.isDirectory()
				? entry.name
				: [".json", ".yaml", ".yml"].includes(extension)
					? entry.name.slice(0, -extension.length)
					: "";
			if (candidate && SAFE_LOCALE_PATTERN.test(candidate)) {
				locales.set(candidate.toLowerCase(), candidate);
			}
		}
		for (const actualLocale of locales.values()) {
			const messages = await this.#loadLocale(actualLocale);
			if (messages) translations[actualLocale] = messages;
		}
		return translations;
	}

	async #loadLocale(
		locale: string,
	): Promise<MessageTree | MessageCatalog | null> {
		// Validate locale to prevent path traversal. A locale like
		// `../../etc/passwd` would escape the rootDir without this check.
		if (!SAFE_LOCALE_PATTERN.test(locale)) return null;

		const actualLocale = await this.#resolveLocaleName(locale);
		const tree: MessageTree = {};
		let found = false;

		// 1. Flat catalog: `{locale}.{json,yaml,yml}`.
		const flat = await this.#loadFlatFile(actualLocale);
		if (flat) {
			deepMerge(tree, flat);
			found = true;
		}

		// 2. Nested namespaces: scan `{locale}/**` and prefix each file's keys
		//    with its path relative to the locale dir (AdonisJS FS-loader parity).
		const nested = await this.#loadNestedDir(actualLocale);
		if (nested) {
			deepMerge(tree, nested);
			found = true;
		}

		return found ? tree : null;
	}

	async #resolveLocaleName(locale: string): Promise<string> {
		try {
			const entries = await fsp.readdir(this.#rootDir, { withFileTypes: true });
			const lower = locale.toLowerCase();
			for (const entry of entries) {
				const ext = path.extname(entry.name).toLowerCase();
				const candidate = entry.isDirectory()
					? entry.name
					: [".json", ".yaml", ".yml"].includes(ext)
						? entry.name.slice(0, -ext.length)
						: "";
				if (candidate.toLowerCase() === lower) return candidate;
			}
		} catch (error) {
			if (errorCode(error) !== "ENOENT") throw error;
		}
		return locale;
	}

	async #loadFlatFile(
		locale: string,
	): Promise<MessageTree | MessageCatalog | null> {
		for (const ext of ["json", "yaml", "yml"] as const) {
			const fullPath = path.join(this.#rootDir, `${locale}.${ext}`);
			// Defense-in-depth: verify the resolved path is still inside rootDir
			// even after the regex check (belt + suspenders).
			if (!isPathInside(this.#rootDir, fullPath)) return null;

			try {
				const raw = await readFileNoFollow(fullPath, this.#rootDir);
				return parseCatalog(raw, ext, `${locale}.${ext}`);
			} catch (err: unknown) {
				// ENOENT = file doesn't exist → try next extension. Any other error
				// (permission denied, invalid JSON, disk failure) is a real problem
				// that must surface — silently swallowing it would turn a config bug
				// into a "missing translation" ghost that's impossible to debug in prod.
				if (errorCode(err) === "ENOENT") continue;
				throw err;
			}
		}
		return null;
	}

	async #loadNestedDir(locale: string): Promise<MessageTree | null> {
		const baseDir = path.join(this.#rootDir, locale);
		// Defense-in-depth: keep the namespace directory inside rootDir.
		if (!isPathInside(this.#rootDir, baseDir)) return null;

		let files: string[];
		try {
			files = await walkDir(baseDir);
		} catch (err: unknown) {
			// No namespace directory for this locale → nothing to load.
			if (
				typeof err === "object" &&
				err !== null &&
				"code" in err &&
				err.code === "ENOENT"
			)
				return null;
			throw err;
		}

		const tree: MessageTree = {};
		let found = false;

		for (const file of files) {
			const ext = path.extname(file).slice(1).toLowerCase();
			if (ext !== "json" && ext !== "yaml" && ext !== "yml") continue;

			const rel = path.relative(baseDir, file);
			const relNoExt = rel.slice(0, rel.length - path.extname(rel).length);
			const segments = relNoExt.split(path.sep).filter(Boolean);
			if (segments.length === 0) continue;

			const raw = await readFileNoFollow(file, this.#rootDir);
			const content = parseCatalog(
				raw,
				ext,
				path.relative(this.#rootDir, file),
			);

			deepMerge(tree, nest(segments, content));
			found = true;
		}

		return found ? tree : null;
	}
}

function parseCatalog(
	input: string,
	format: "json" | "yaml" | "yml",
	filePath?: string,
): MessageTree | MessageCatalog {
	const normalizedInput = input.replace(/^\uFEFF/, "");
	try {
		const catalog: unknown =
			format === "json"
				? JSON.parse(normalizedInput.trim())
				: parseYaml(normalizedInput);
		validateCatalogValue(catalog, "<root>", 0, { keys: 0 });
		return catalog;
	} catch (error) {
		if (filePath && error instanceof Error && error.stack) {
			const stack = error.stack.split("\n");
			stack.splice(1, 0, `    at anonymous (${filePath})`);
			error.stack = stack.join("\n");
		}
		throw error;
	}
}

function validateCatalogValue(
	value: unknown,
	pathLabel: string,
	depth: number,
	state: { keys: number },
): asserts value is MessageTree | MessageCatalog {
	if (depth > MAX_CATALOG_DEPTH) {
		throw new E_ROSETTA_CATALOG_LIMIT_EXCEEDED([
			"catalog",
			`${MAX_CATALOG_DEPTH} nesting levels`,
		]);
	}
	if (
		!value ||
		typeof value !== "object" ||
		(depth === 0 && Array.isArray(value))
	) {
		throw new E_ROSETTA_INVALID_CATALOG([
			`Translation catalog '${pathLabel}' must be an object mapping or scalar value`,
		]);
	}
	for (const [key, child] of Object.entries(value)) {
		state.keys += 1;
		if (state.keys > MAX_CATALOG_KEYS) {
			throw new E_ROSETTA_CATALOG_LIMIT_EXCEEDED([
				"catalog",
				`the ${MAX_CATALOG_KEYS} key limit`,
			]);
		}
		assertSafeKey(key);
		// An array is a mapping keyed by index (`items.0`, `items.1`), checked
		// like any other: same depth, key and value limits.
		if (child !== null && typeof child === "object") {
			validateCatalogValue(child, `${pathLabel}.${key}`, depth + 1, state);
		} else if (
			!["string", "number", "boolean"].includes(typeof child) &&
			child !== null
		) {
			throw new E_ROSETTA_INVALID_CATALOG([
				`Unsupported translation value at '${pathLabel}.${key}'`,
			]);
		}
	}
}

/**
 * Recursively collect every file path under `dir`. Entry names from `readdir`
 * are single path components, so they cannot contain `..` — traversal stays
 * contained within `dir`.
 */
async function walkDir(dir: string): Promise<string[]> {
	const directoryStat = await fsp.lstat(dir);
	if (directoryStat.isSymbolicLink()) {
		throw new E_ROSETTA_UNSAFE_PATH([
			`Translation directory cannot be a symbolic link: ${dir}`,
		]);
	}
	if (!directoryStat.isDirectory()) {
		throw new E_ROSETTA_INVALID_PATH(["directory", dir]);
	}
	const out: string[] = [];
	const entries = await fsp.readdir(dir, { withFileTypes: true });
	entries.sort(compareDirectoryEntries);
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...(await walkDir(full)));
		} else if (entry.isFile()) {
			out.push(full);
		}
	}
	return out;
}

function compareDirectoryEntries(
	left: import("node:fs").Dirent,
	right: import("node:fs").Dirent,
): number {
	return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

async function readFileNoFollow(
	filePath: string,
	rootDir: string,
): Promise<string> {
	const fileStat = await fsp.lstat(filePath);
	if (fileStat.isSymbolicLink()) {
		throw new E_ROSETTA_UNSAFE_PATH([
			`Translation file cannot be a symbolic link: ${filePath}`,
		]);
	}
	const [canonicalRoot, canonicalFile] = await Promise.all([
		fsp.realpath(rootDir),
		fsp.realpath(filePath),
	]);
	if (!isPathInside(canonicalRoot, canonicalFile)) {
		throw new E_ROSETTA_UNSAFE_PATH([
			`Translation file resolves outside its root: ${filePath}`,
		]);
	}
	const handle = await fsp.open(
		filePath,
		fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
	);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new E_ROSETTA_INVALID_PATH(["file", filePath]);
		if (stat.size > MAX_CATALOG_BYTES) {
			throw new E_ROSETTA_CATALOG_LIMIT_EXCEEDED([
				"file",
				`the ${MAX_CATALOG_BYTES} byte limit: ${filePath}`,
			]);
		}
		return await handle.readFile("utf8");
	} finally {
		await handle.close();
	}
}

/** Wrap `value` in a nested object following `segments` (`["a","b"] → {a:{b:value}}`). */
function nest(
	segments: string[],
	value: MessageTree | MessageCatalog,
): MessageTree {
	const root: MessageTree = {};
	// The last segment is the one written; everything before it is walked.
	// Split off by name so neither has to be read back out of the array.
	const path = [...segments];
	const last = path.pop();
	if (last === undefined) return root;
	let node = root;
	for (const segment of path) {
		assertSafeKey(segment);
		const child: MessageTree = {};
		node[segment] = child;
		node = child;
	}
	assertSafeKey(last);
	node[last] = value;
	return root;
}

/** Deep-merge `source` into `target`, recursing into nested object nodes. */
function deepMerge(
	target: MessageTree,
	source: MessageTree | MessageCatalog,
): void {
	for (const [key, value] of Object.entries(source)) {
		assertSafeKey(key);
		const existing = target[key];
		// Lists are replaced whole, not merged index by index.
		if (isMessageTree(value) && isMessageTree(existing)) {
			deepMerge(existing, value);
		} else {
			target[key] = value;
		}
	}
}

/** The `code` of a Node system error (`ENOENT`, …), if it is one. */
function errorCode(error: unknown): unknown {
	return error instanceof Error ? Reflect.get(error, "code") : undefined;
}

function isMessageTree(value: unknown): value is MessageTree {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSafeKey(key: string): void {
	if (DANGEROUS_KEYS.has(key)) {
		throw new E_ROSETTA_UNSAFE_KEY(["translation", key]);
	}
}

function isPathInside(root: string, candidate: string): boolean {
	const relative = path.relative(path.resolve(root), path.resolve(candidate));
	return (
		relative === "" ||
		(!relative.startsWith("..") && !path.isAbsolute(relative))
	);
}

/**
 * Minimal YAML parser for locale files. Supports:
 * - Nested keys via indentation
 * - Quoted and unquoted scalar values
 * - Colons in values (URLs like `https://example.com`)
 * - Multiline block scalars: `|` (literal) and `>` (folded), with the
 *   chomping (`-`, `+`) and indentation (`1`-`9`) indicators, read as YAML
 *   1.2 reads them (the `yaml` package upstream loads catalogs with)
 * - Comments (`#`)
 *
 * Unsupported YAML constructs fail closed instead of being partially loaded.
 * Locale catalogs intentionally accept mappings and scalar message values only.
 */
function parseYaml(input: string): MessageTree {
	const root: MessageTree = {};
	const stack: Array<{ indent: number; node: MessageTree }> = [
		{ indent: -1, node: root },
	];
	const lines = input.split(/\r?\n/);
	let i = 0;
	let previousIndent = 0;
	let previousWasMapping = false;
	let hasValue = false;

	while (i < lines.length) {
		const rawLine = lines[i];
		i++;
		// `i` was bounded by the loop condition before the increment, so this
		// cannot fire — it is where that bound is stated.
		if (rawLine === undefined) break;
		if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
		if (/^\s*\t/.test(rawLine)) {
			throw new E_ROSETTA_INVALID_CATALOG([
				`Tabs are not valid YAML indentation on line ${i}`,
			]);
		}

		if (["---", "..."].includes(rawLine.trim())) continue;
		const indent = rawLine.match(/^ */)?.[0].length ?? 0;
		if (stack.length === 1 && indent !== 0) {
			throw new E_ROSETTA_INVALID_CATALOG([
				`Top-level YAML keys must not be indented on line ${i}`,
			]);
		}
		if (hasValue && indent > previousIndent && !previousWasMapping) {
			throw new E_ROSETTA_INVALID_CATALOG([
				`Unexpected YAML indentation on line ${i}`,
			]);
		}
		const content = rawLine.slice(indent);
		const delimiter = findYamlMappingDelimiter(content);
		if (delimiter < 0) {
			throw new E_ROSETTA_INVALID_CATALOG([
				`Unsupported YAML syntax on line ${i}: ${rawLine}`,
			]);
		}
		const parsedKey = parseScalar(content.slice(0, delimiter).trim());
		if (typeof parsedKey !== "string" || !parsedKey) {
			throw new E_ROSETTA_INVALID_CATALOG([
				`YAML mapping keys must be strings on line ${i}`,
			]);
		}
		const key = parsedKey;
		assertSafeKey(key);
		let valueRaw = content.slice(delimiter + 1).trim();
		if (/^(?:&|\*|!|<<\s*:|\[|\{)/.test(valueRaw)) {
			throw new E_ROSETTA_INVALID_CATALOG([
				`Unsupported YAML construct for key '${key}'. Rosetta locale files accept mappings and scalar messages only.`,
			]);
		}

		let top = stack.at(-1);
		while (stack.length > 1 && top !== undefined && indent <= top.indent) {
			stack.pop();
			top = stack.at(-1);
		}
		// The stack is seeded with a root frame and only ever popped down to it.
		if (top === undefined)
			throw new E_ROSETTA_INTERNAL(["YAML parser lost its root"]);
		const parent = top.node;
		if (Object.hasOwn(parent, key)) {
			throw new E_ROSETTA_DUPLICATE_KEY(["YAML", key]);
		}

		// Block scalar: `|` (literal) or `>` (folded).
		const header = parseBlockHeader(valueRaw, i);
		if (header !== undefined) {
			const block = parseBlockScalar(lines, i, indent, header);
			parent[key] = block.value;
			i = block.nextIndex;
			previousIndent = indent;
			previousWasMapping = false;
			hasValue = true;
			continue;
		}

		if (!valueRaw) {
			const child: MessageTree = {};
			parent[key] = child;
			stack.push({ indent, node: child });
			previousIndent = indent;
			previousWasMapping = true;
			hasValue = true;
			continue;
		}

		// Strip inline comments: `value # comment` → `value`. But only if the `#`
		// is preceded by whitespace (to avoid stripping inside URLs like `#fragment`).
		valueRaw = stripInlineComment(valueRaw);

		parent[key] = parseScalar(valueRaw);
		previousIndent = indent;
		previousWasMapping = false;
		hasValue = true;
	}

	return root;
}

function findYamlMappingDelimiter(line: string): number {
	let quote: "'" | '"' | undefined;
	for (let index = 0; index < line.length; index++) {
		const char = line[index];
		if (quote === '"' && char === "\\") {
			index++;
			continue;
		}
		if (char === quote) {
			quote = undefined;
			continue;
		}
		if (!quote && (char === "'" || char === '"')) {
			quote = char;
			continue;
		}
		if (
			!quote &&
			char === ":" &&
			(index === line.length - 1 || /\s/.test(line[index + 1] ?? ""))
		) {
			return index;
		}
	}
	return -1;
}

interface BlockHeader {
	fold: boolean;
	chomp: "strip" | "clip" | "keep";
	/** The explicit indentation indicator, relative to the key's indentation. */
	indentation?: number;
}

/**
 * Read a block scalar header (`|`, `>-`, `|2+`, `> # note`...); `undefined`
 * when the value is not one. A value that starts like a header but is not a
 * valid one (`|foo`, `|0`, `|#c`) is refused, as YAML refuses it, rather than
 * read as a plain string.
 */
function parseBlockHeader(
	valueRaw: string,
	line: number,
): BlockHeader | undefined {
	if (!valueRaw.startsWith("|") && !valueRaw.startsWith(">")) return undefined;
	const match = /^([|>])(?:([1-9])([-+])?|([-+])([1-9])?)?(?:\s+#.*)?$/.exec(
		valueRaw,
	);
	if (match === null) {
		throw new E_ROSETTA_INVALID_CATALOG([
			`Invalid YAML block scalar header on line ${line}: ${valueRaw}`,
		]);
	}
	const chomp = match[3] ?? match[4];
	const indentation = match[2] ?? match[5];
	return {
		fold: match[1] === ">",
		chomp: chomp === "-" ? "strip" : chomp === "+" ? "keep" : "clip",
		...(indentation !== undefined && { indentation: Number(indentation) }),
	};
}

function leadingSpaces(line: string): number {
	const index = line.search(/[^ ]/);
	return index < 0 ? line.length : index;
}

/**
 * Consume a block scalar whose header is on line `startIndex` (1-based, so
 * the index of its first content line). Returns its value, as YAML 1.2 reads
 * it, and the index of the first line past the block.
 *
 * - The content indentation is the indicator's, else the first non-empty
 *   line's; a leading empty line with more spaces than that is refused, as
 *   YAML refuses it.
 * - A line of spaces only is empty when it has no more spaces than the
 *   content indentation, else content (its extra spaces). As in the `yaml`
 *   package, a strip or clip block does not end on such lines that have no
 *   more spaces than its first line (they only differ with an indentation
 *   indicator), and a last line with no line break after it is not an
 *   empty line.
 * - Chomping: strip keeps no final line break, clip one, keep all of them
 *   with the trailing empty lines.
 */
function parseBlockScalar(
	lines: string[],
	startIndex: number,
	indent: number,
	header: BlockHeader,
): { value: string; nextIndex: number } {
	let contentIndent =
		header.indentation === undefined ? undefined : indent + header.indentation;
	if (contentIndent === undefined) {
		let maxLeading = 0;
		for (let j = startIndex; j < lines.length; j++) {
			const line = lines[j] ?? "";
			const spaces = leadingSpaces(line);
			if (spaces === line.length) {
				maxLeading = Math.max(maxLeading, spaces);
				continue;
			}
			if (spaces > indent) {
				if (maxLeading > spaces) {
					throw new E_ROSETTA_INVALID_CATALOG([
						`A YAML block scalar has a leading empty line indented more than its content on line ${j + 1}; use an indentation indicator`,
					]);
				}
				contentIndent = spaces;
			}
			break;
		}
	}

	/** Content lines (indentation removed), each after the empty lines before it. */
	const content: Array<{ text: string; emptyBefore: number; spaces?: number }> =
		[];
	let firstIndent: number | undefined;
	let empty = 0;
	let i = startIndex;
	for (; i < lines.length; i++) {
		const line = lines[i] ?? "";
		const spaces = leadingSpaces(line);
		if (spaces === line.length) {
			if (contentIndent !== undefined && spaces > contentIndent) {
				content.push({
					text: line.slice(contentIndent),
					emptyBefore: empty,
					spaces,
				});
				empty = 0;
			} else {
				empty++;
			}
			continue;
		}
		if (contentIndent === undefined || spaces < contentIndent) break;
		firstIndent ??= spaces;
		content.push({ text: line.slice(contentIndent), emptyBefore: empty });
		empty = 0;
	}
	if (firstIndent === undefined) {
		// No text at all, only empty lines: the `yaml` package keeps one line
		// feed per line break of the block, and at least one (`|+` alone, with
		// nothing after it, is empty).
		const region = i - startIndex;
		const breaks = i === lines.length ? region - 1 : region;
		const value =
			header.chomp === "keep" &&
			region > 0 &&
			(breaks > 0 || lines.at(-1) !== "")
				? "\n".repeat(Math.max(1, breaks))
				: "";
		return { value, nextIndex: i };
	}
	// The last line of the file has no line break after it: when it holds
	// spaces only it adds no empty line (with a final line break, it is the ""
	// that `split` leaves).
	if (i === lines.length && empty > 0) {
		const last = lines.at(-1) ?? "";
		if (contentIndent === undefined || last.length <= contentIndent) empty--;
	}
	if (header.chomp !== "keep") {
		for (
			let last = content.at(-1);
			last?.spaces !== undefined && last.spaces <= firstIndent;
			last = content.at(-1)
		) {
			content.pop();
		}
	}

	let value = "";
	let previous: string | undefined;
	for (const { text, emptyBefore } of content) {
		if (previous === undefined) {
			value += "\n".repeat(emptyBefore);
		} else if (header.fold && !isSpaced(previous) && !isSpaced(text)) {
			// Folding: a single break between two text lines is a space, and
			// n empty lines between them are n line feeds.
			value += emptyBefore === 0 ? " " : "\n".repeat(emptyBefore);
		} else {
			value += "\n".repeat(emptyBefore + 1);
		}
		value += text;
		previous = text;
	}
	if (header.chomp === "keep") {
		value += "\n".repeat((content.length > 0 ? 1 : 0) + empty);
	} else if (header.chomp === "clip" && content.length > 0) {
		value += "\n";
	}
	return { value, nextIndex: i };
}

/** A more-indented line of a folded scalar: it and the breaks around it are kept. */
function isSpaced(text: string): boolean {
	return text.startsWith(" ") || text.startsWith("\t");
}

function parseScalar(value: string): string | number | boolean | null {
	if (value.startsWith('"')) {
		if (!value.endsWith('"'))
			throw new E_ROSETTA_INVALID_CATALOG([
				"Unclosed double-quoted YAML scalar",
			]);
		try {
			const parsed: unknown = JSON.parse(value);
			if (typeof parsed === "string") return parsed;
			throw new SyntaxError("Not a JSON string");
		} catch (error) {
			throw new E_ROSETTA_INVALID_CATALOG(
				["Invalid double-quoted YAML scalar"],
				{
					cause: error,
				},
			);
		}
	}
	if (value.startsWith("'")) {
		if (!value.endsWith("'"))
			throw new E_ROSETTA_INVALID_CATALOG([
				"Unclosed single-quoted YAML scalar",
			]);
		// Single-quoted: only '' escape (doubled apostrophe → single)
		return value.slice(1, -1).replace(/''/g, "'");
	}
	const normalized = value.toLowerCase();
	if (normalized === "true") return true;
	if (normalized === "false") return false;
	if (normalized === "null" || value === "~") return null;

	const n = Number(value);
	if (Number.isFinite(n) && value !== "") return n;

	return value;
}

function stripInlineComment(value: string): string {
	let quote: "'" | '"' | undefined;
	for (let index = 0; index < value.length; index++) {
		const char = value[index];
		if (quote === '"' && char === "\\") {
			index++;
			continue;
		}
		if (char === quote) {
			if (quote === "'" && value[index + 1] === "'") {
				index++;
				continue;
			}
			quote = undefined;
			continue;
		}
		if (!quote && (char === "'" || char === '"')) {
			quote = char;
			continue;
		}
		if (!quote && char === "#" && /\s/.test(value[index - 1] ?? "")) {
			return value.slice(0, index).trimEnd();
		}
	}
	return value;
}
