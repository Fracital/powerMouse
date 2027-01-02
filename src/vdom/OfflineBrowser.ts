// jsdom-style offline/headless virtual page API: fetches HTML and CSS through a
// pluggable network transport (or accepts raw HTML), builds an isolated
// VirtualDocument + ScopedStyleEngine, supports selectors, computed styles, and
// event dispatch, and provides deterministic dispose().

import {
	scopeCSS,
	ScopedStyleEngine,
	type ComputedStyleResult,
	type MatchedRule,
	type ViewportMediaEnv,
} from './ScopedCSS';
import {
	parseHTMLDocument,
	VirtualDocument,
	VirtualElement,
	VirtualEvent,
} from './VirtualDOM';

const CSS_IMPORT_OR_ESCAPE_RE = /@(?:import|\\)/i;

export interface VirtualFetchResponse {
	ok: boolean;
	status: number;
	text(): Promise<string>;
}

export type VirtualFetchTransport = (
	url: string,
	init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<VirtualFetchResponse>;

export interface VirtualPageOptions {
	html?: string;
	fetch?: VirtualFetchTransport;
	allowHostNetwork?: boolean;
	loadStylesheets?: boolean;
	viewport?: Partial<ViewportMediaEnv>;
	instanceId?: string;
	resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
}

export interface VirtualPage {
	readonly url: string;
	readonly origin: string;
	readonly instanceId: string;
	readonly document: VirtualDocument;
	readonly styles: ScopedStyleEngine;
	readonly isDisposed: boolean;
	querySelector(selector: string): VirtualElement | null;
	querySelectorAll(selector: string): VirtualElement[];
	getElementById(id: string): VirtualElement | null;
	getElementsByClassName(classNames: string): VirtualElement[];
	getElementsByTagName(tagName: string): VirtualElement[];
	getComputedStyle(element: VirtualElement): ComputedStyleResult;
	getMatchedRules(element: VirtualElement): MatchedRule[];
	dispatchEvent(
		target: VirtualElement | VirtualDocument,
		event: VirtualEvent,
	): boolean;
	addStyleSheet(css: string, baseUrl?: string): number;
	serialize(): string;
	dispose(): void;
}

let nextPageCounter = 1;

function resolveVirtualUrl(raw: string, baseUrl: string): string {
	try {
		return new URL(raw, baseUrl).href;
	} catch {
		return raw;
	}
}

export async function createVirtualPage(
	url: string,
	options: VirtualPageOptions | null = {},
): Promise<VirtualPage> {
	const opts = options ?? {};
	const instanceId = opts.instanceId ?? `page-${nextPageCounter++}`;
	const transport: VirtualFetchTransport | null =
		opts.fetch ??
		(opts.allowHostNetwork === true && typeof globalThis.fetch === 'function'
			? (u, init) => globalThis.fetch(u, init)
			: null);

	const abortController = new AbortController();
	let html = opts.html;

	if (html === undefined) {
		if (!transport) {
			throw new Error(
				'createVirtualPage requires either options.html or a fetch transport',
			);
		}
		const res = await transport(url, { signal: abortController.signal });
		if (!res.ok) {
			throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
		}
		html = await res.text();
	}

	const document = parseHTMLDocument(html, url);
	const styles = new ScopedStyleEngine(instanceId, opts.viewport);
	const loadedCssUrls = new Set<string>();

	const loadCssWithImports = async (
		cssText: string,
		baseUrl: string,
		depth = 0,
	): Promise<void> => {
		if (depth > 8) return;
		// Load @import sheets before the importing sheet so CSS cascade order matches spec.
		if (
			transport &&
			cssText.indexOf('@') !== -1 &&
			CSS_IMPORT_OR_ESCAPE_RE.test(cssText)
		) {
			const preScoped = scopeCSS(cssText, {
				instanceId,
				baseUrl,
				resolveUrl: opts.resolveUrl,
			});
			for (const importUrl of preScoped.imports) {
				const resolved = resolveVirtualUrl(importUrl, baseUrl);
				if (loadedCssUrls.has(resolved)) continue;
				loadedCssUrls.add(resolved);
				try {
					const res = await transport(resolved, {
						signal: abortController.signal,
					});
					if (res.ok) {
						const importedCss = await res.text();
						await loadCssWithImports(importedCss, resolved, depth + 1);
					}
				} catch {
					// Ignore individual stylesheet fetch failures in offline mode.
				}
			}
		}
		styles.addStylesheet(cssText, {
			baseUrl,
			resolveUrl: opts.resolveUrl,
		});
	};

	if (opts.loadStylesheets !== false) {
		// Load inline <style> elements and external <link rel="stylesheet"> in DOM order.
		const styleOrLink = document.querySelectorAll(
			'style, link[rel~="stylesheet" i]',
		);
		for (const el of styleOrLink) {
			if (el.localName === 'style') {
				const css = el.textContent;
				if (css.trim()) {
					await loadCssWithImports(css, url);
				}
			} else if (el.localName === 'link') {
				const href = el.getAttribute('href');
				if (!href || !transport) continue;
				const resolved = resolveVirtualUrl(href, url);
				if (loadedCssUrls.has(resolved)) continue;
				loadedCssUrls.add(resolved);
				try {
					const res = await transport(resolved, {
						signal: abortController.signal,
					});
					if (res.ok) {
						const css = await res.text();
						await loadCssWithImports(css, resolved);
					}
				} catch {
					// Ignore individual external stylesheet fetch errors.
				}
			}
		}
	}

	let disposed = false;

	const assertAlive = (): void => {
		if (disposed) {
			throw new Error(`VirtualPage '${instanceId}' has been disposed`);
		}
	};

	const page: VirtualPage = {
		url: document.url,
		origin: document.origin,
		instanceId,
		document,
		styles,
		get isDisposed() {
			return disposed;
		},
		querySelector(selector: string) {
			assertAlive();
			return document.querySelector(selector);
		},
		querySelectorAll(selector: string) {
			assertAlive();
			return document.querySelectorAll(selector);
		},
		getElementById(id: string) {
			assertAlive();
			return document.getElementById(id);
		},
		getElementsByClassName(classNames: string) {
			assertAlive();
			return document.getElementsByClassName(classNames);
		},
		getElementsByTagName(tagName: string) {
			assertAlive();
			return document.getElementsByTagName(tagName);
		},
		getComputedStyle(element: VirtualElement) {
			assertAlive();
			if (element.ownerDocument !== document) {
				throw new Error(
					'Cross-document style lookup denied: element belongs to a different VirtualDocument',
				);
			}
			return styles.getComputedStyle(element);
		},
		getMatchedRules(element: VirtualElement) {
			assertAlive();
			if (element.ownerDocument !== document) {
				throw new Error(
					'Cross-document style lookup denied: element belongs to a different VirtualDocument',
				);
			}
			return styles.getMatchedRules(element);
		},
		dispatchEvent(target, event) {
			assertAlive();
			if (target !== document && target.ownerDocument !== document) {
				throw new Error(
					'Cross-document event dispatch denied: target belongs to a different VirtualDocument',
				);
			}
			return target.dispatchEvent(event);
		},
		addStyleSheet(css: string, baseUrl = url) {
			assertAlive();
			return styles.addStylesheet(css, {
				baseUrl,
				resolveUrl: opts.resolveUrl,
			}).sheetId;
		},
		serialize() {
			assertAlive();
			return document.serialize();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			try {
				abortController.abort();
			} catch {
				// Ignore abort listener errors during dispose.
			}
			styles.clear();
			try {
				document.dispose();
			} catch {
				// Ignore document teardown errors during dispose.
			}
			loadedCssUrls.clear();
		},
	};

	return page;
}
