import type { RequestRule, RequestRuleAction } from '../transport/messages';

export interface CompiledRule {
	/** the rule's index in the host's list, reported through onRequest */
	index: number;
	action: 'block' | RequestRuleAction;
	matches(url: URL, method: string, destination: string, site: string): boolean;
}

interface URLPatternLike {
	test(input: string): boolean;
}

const hasLowerAscii = (text: string): boolean => {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c >= 97 && c <= 122) return true;
	}
	return false;
};
const UPPER_ASCII_RE = /[A-Z]/;

/**
 * Compile the host's rules once. URLPattern is Chrome-only today: when the
 * constructor is missing or a pattern is invalid, that rule is skipped with
 * one warning naming it, the rest apply.
 */
export function compileRules(rules: RequestRule[]): CompiledRule[] {
	const compiled: CompiledRule[] = [];
	const Pattern = (globalThis as Record<string, unknown>).URLPattern as
		(new (input: string) => URLPatternLike) | undefined;
	for (let index = 0; index < rules.length; index++) {
		const rule = rules[index];
		let pattern: URLPatternLike | null = null;
		if (rule.match.url !== undefined) {
			try {
				if (typeof Pattern !== 'function')
					throw new Error('URLPattern is not available in this browser');
				pattern = new Pattern(rule.match.url);
			} catch (error) {
				console.warn(
					`Stomp: request rule skipped, its url pattern ${JSON.stringify(rule.match.url)} cannot be compiled: ${String(error)}`,
				);
				continue;
			}
		}
		let methods: Set<string> | undefined;
		if (rule.match.method !== undefined) {
			methods = new Set();
			for (let i = 0; i < rule.match.method.length; i++)
				methods.add(rule.match.method[i].toUpperCase());
		}
		const destinations =
			rule.match.destination !== undefined
				? new Set<string>(rule.match.destination)
				: undefined;
		let sites: Set<string> | undefined;
		if (rule.match.site !== undefined) {
			sites = new Set();
			for (let i = 0; i < rule.match.site.length; i++)
				sites.add(rule.match.site[i].toLowerCase());
		}
		compiled.push({
			index,
			action: rule.action,
			matches: (url, method, destination, site) =>
				(methods === undefined ||
					methods.has(hasLowerAscii(method) ? method.toUpperCase() : method)) &&
				(destinations === undefined || destinations.has(destination)) &&
				(sites === undefined ||
					sites.has(UPPER_ASCII_RE.test(site) ? site.toLowerCase() : site)) &&
				(pattern === null || pattern.test(url.href)),
		});
	}
	return compiled;
}

const hasOwn = Object.prototype.hasOwnProperty;

/** set and delete headers as an action says */
export function applyHeaderRule(
	headers: Headers,
	changes: Record<string, string | null> | undefined,
) {
	if (!changes) return;
	for (const name in changes) {
		if (!hasOwn.call(changes, name)) continue;
		const value = changes[name];
		try {
			if (value === null) headers.delete(name);
			else headers.set(name, value);
		} catch {
			// Skip invalid header names or non-ByteString/CRLF values.
		}
	}
}
