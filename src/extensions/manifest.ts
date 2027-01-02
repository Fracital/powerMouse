const HAS_OWN = Object.prototype.hasOwnProperty;
// manifest.json and _locales as extension authors write them, and
// chrome.i18n's message substitution. Ported from STicks (src/manifest.ts).
import type { Manifest } from './types';

const MESSAGE_TOKEN_RE = /\$\$|\$([a-zA-Z0-9_@]+)\$|\$(\d)/g;
const MSG_RE = /__MSG_([A-Za-z0-9_@]+)__/g;

function isTrailingComma(text: string, start: number): boolean {
	for (let i = start; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 32 || code === 9 || code === 10 || code === 13) continue;
		if (code === 47) {
			const next = text.charCodeAt(i + 1);
			if (next === 47) {
				const nl = text.indexOf('\n', i + 2);
				if (nl < 0) return false;
				i = nl;
				continue;
			}
			if (next === 42) {
				const end = text.indexOf('*/', i + 2);
				if (end < 0) return false;
				i = end + 1;
				continue;
			}
		}
		return code === 125 || code === 93;
	}
	return false;
}

const TRAILING_COMMA_RE = /,\s*[}\]]/;

/** JSON as extension authors write it: comments, trailing commas and a BOM are allowed */
export function parseLooseJson(text: string): unknown {
	const len = text.length;
	const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	if (
		text.indexOf('//', start) < 0 &&
		text.indexOf('/*', start) < 0 &&
		!TRAILING_COMMA_RE.test(text)
	) {
		return JSON.parse(start === 0 ? text : text.slice(start));
	}
	let out = '';
	let changed = false;
	let sliceStart = start;
	let inString = false;
	for (let at = start; at < len; at++) {
		const code = text.charCodeAt(at);
		if (inString) {
			if (code === 92) at++;
			else if (code === 34) inString = false;
			continue;
		}
		if (code === 34) {
			inString = true;
		} else if (code === 47) {
			const next = text.charCodeAt(at + 1);
			if (next === 47) {
				out += text.slice(sliceStart, at) + '\n';
				changed = true;
				const nl = text.indexOf('\n', at + 2);
				at = nl < 0 ? len : nl;
				sliceStart = at + 1;
			} else if (next === 42) {
				out += text.slice(sliceStart, at);
				changed = true;
				const end = text.indexOf('*/', at + 2);
				if (end < 0) {
					sliceStart = len;
					break;
				}
				at = end + 1;
				sliceStart = at + 1;
			}
		} else if (code === 44 && isTrailingComma(text, at + 1)) {
			out += text.slice(sliceStart, at);
			changed = true;
			sliceStart = at + 1;
		}
	}
	if (!changed) return JSON.parse(start === 0 ? text : text.slice(start));
	if (sliceStart < len) out += text.slice(sliceStart);
	return JSON.parse(out);
}

export function parseManifest(text: string): Manifest {
	let value: unknown;
	try {
		value = parseLooseJson(text);
	} catch (error) {
		throw new Error(
			`manifest.json is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
			{ cause: error },
		);
	}
	if (
		!value ||
		typeof value !== 'object' ||
		typeof (value as Manifest).name !== 'string'
	)
		throw new Error('manifest.json has no "name"');
	const version = (value as Manifest).manifest_version;
	if (version !== undefined && version !== 2 && version !== 3)
		throw new Error(
			`manifest.json says manifest_version ${String(version)}; STomp runs 2 and 3`,
		);
	return value as Manifest;
}

export type Message = {
	message: string;
	placeholders?: Record<string, { content: string }>;
};
export type Messages = Record<string, Message>;

/** a messages.json, keys lowercased (getMessage is case-insensitive) */
export function normalizeMessages(raw: unknown): Messages {
	const out: Messages = Object.create(null);
	if (!raw || typeof raw !== 'object') return out;
	const messages = raw as Record<string, Message>;
	const hasOwn = Object.prototype.hasOwnProperty;
	for (const key in messages) {
		if (!hasOwn.call(messages, key)) continue;
		const value = messages[key];
		if (value && typeof value.message === 'string')
			out[key.toLowerCase()] = value;
	}
	return out;
}

/** the locales to try, most specific first: the browser's language, its base, the default */
export function localeChain(
	defaultLocale: string | undefined,
	language: string,
): string[] {
	let ui = language;
	let dash = language.indexOf('-');
	if (dash !== -1) {
		let out = '';
		let last = 0;
		while (dash !== -1) {
			out += language.slice(last, dash) + '_';
			last = dash + 1;
			dash = language.indexOf('-', last);
		}
		ui = out + language.slice(last);
	}
	const sep = ui.indexOf('_');
	if (sep === -1) {
		return defaultLocale && defaultLocale !== ui ? [ui, defaultLocale] : [ui];
	}
	const base = ui.slice(0, sep);
	if (defaultLocale && defaultLocale !== ui && defaultLocale !== base) {
		return [ui, base, defaultLocale];
	}
	return [ui, base];
}

/** the `@@` messages Chrome predefines */
export function specialMessages(
	id: string,
	uiLocale: string,
): Record<string, string> {
	return {
		'@@extension_id': id,
		'@@ui_locale': uiLocale,
		'@@bidi_dir': 'ltr',
		'@@bidi_reversed_dir': 'rtl',
		'@@bidi_start_edge': 'left',
		'@@bidi_end_edge': 'right',
	};
}

/** chrome.i18n.getMessage over catalogs, most specific first */
export function getMessage(
	catalogs: Messages[],
	name: string,
	substitutions: unknown,
	special: Record<string, string>,
): string {
	const lower = String(name).toLowerCase();
	if (lower.startsWith('@@'))
		return HAS_OWN.call(special, lower) ? special[lower] : '';
	let entry: Message | undefined;
	for (const catalog of catalogs) {
		if (HAS_OWN.call(catalog, lower)) {
			entry = catalog[lower];
			if (entry) break;
		}
	}
	if (!entry) return '';
	const msg = entry.message;
	if (!msg.includes('$')) return msg;
	const subs = Array.isArray(substitutions)
		? substitutions.map(String)
		: substitutions === undefined
			? []
			: [String(substitutions)];
	const fill = (text: string): string => {
		let dollar = text.indexOf('$');
		if (dollar === -1) return text;
		const tLen = text.length;
		let out = '';
		let last = 0;
		while (dollar !== -1 && dollar + 1 < tLen) {
			const next = text.charCodeAt(dollar + 1);
			if (next === 36) {
				out += text.slice(last, dollar) + '$';
				last = dollar + 2;
				dollar = text.indexOf('$', last);
			} else if (next >= 48 && next <= 57) {
				out += text.slice(last, dollar) + (subs[next - 49] ?? '');
				last = dollar + 2;
				dollar = text.indexOf('$', last);
			} else {
				dollar = text.indexOf('$', dollar + 1);
			}
		}
		return last === 0 ? text : out + text.slice(last);
	};
	const placeholders: Record<string, string> = Object.create(null);
	if (entry.placeholders) {
		const rawPlaceholders = entry.placeholders;
		for (const placeholder in rawPlaceholders) {
			if (!HAS_OWN.call(rawPlaceholders, placeholder)) continue;
			placeholders[placeholder.toLowerCase()] = fill(
				rawPlaceholders[placeholder]?.content ?? '',
			);
		}
	}
	return msg.replace(
		MESSAGE_TOKEN_RE,
		(whole, placeholder?: string, digit?: string) => {
			if (placeholder) {
				const key = placeholder.toLowerCase();
				return HAS_OWN.call(placeholders, key) ? placeholders[key] : whole;
			}
			if (digit) return subs[Number(digit) - 1] ?? '';
			return '$';
		},
	);
}

/** `__MSG_name__` filled in (manifest strings, content-script CSS) */
export function localize(
	text: string,
	catalogs: Messages[],
	special: Record<string, string>,
): string {
	if (!text.includes('__MSG_')) return text;
	return text.replace(
		MSG_RE,
		(whole, name: string) =>
			getMessage(catalogs, name, undefined, special) || whole,
	);
}

/** the icon of the size nearest above `size` (the largest when none is) */
export function pickIcon(
	icons: string | Record<string, string> | undefined,
	size = 32,
): string | null {
	if (!icons) return null;
	if (typeof icons === 'string') return icons;
	let bestAbove = Infinity;
	let bestAboveIcon: string | null = null;
	let largest = -Infinity;
	let largestIcon: string | null = null;
	for (const key in icons) {
		if (!Object.hasOwn(icons, key)) continue;
		const candidate = Number(key);
		if (!Number.isFinite(candidate)) continue;
		const icon = icons[key];
		if (candidate >= size && candidate < bestAbove) {
			bestAbove = candidate;
			bestAboveIcon = icon;
		}
		if (candidate > largest) {
			largest = candidate;
			largestIcon = icon;
		}
	}
	return bestAboveIcon ?? largestIcon;
}
