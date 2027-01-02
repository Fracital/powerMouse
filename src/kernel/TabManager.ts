// Kernel-level tab manager for Stomp with history navigation, background tab
// freezing, built-in stomp://home HTML generation, VirtualPage lifecycle
// ownership, and deterministic dispose().

import {
	createVirtualPage,
	type VirtualFetchTransport,
	type VirtualPage,
} from '../vdom/OfflineBrowser';
import type { KernelMode, KernelSubsystem, SubsystemContext } from './Kernel';

export const STOMP_HOMEPAGE_URL = 'stomp://home';

export type TabState = 'active' | 'background' | 'frozen' | 'closed';

export interface StompHomepageOptions {
	title?: string;
	version?: string;
	mode?: KernelMode;
	aotEnabled?: boolean;
	jitEnabled?: boolean;
	bookmarks?: ReadonlyArray<{ label: string; url: string }>;
}

export interface TabRecord {
	readonly id: string;
	title: string;
	url: string;
	history: string[];
	historyIndex: number;
	state: TabState;
	frozen: boolean;
	frozenAt: number | null;
	readonly createdAt: number;
	lastActiveAt: number;
	page: VirtualPage | null;
	readonly canGoBack: boolean;
	readonly canGoForward: boolean;
}

export interface CreateTabOptions {
	url?: string;
	html?: string;
	title?: string;
	active?: boolean;
	loadPage?: boolean;
}

export interface NavigateOptions {
	html?: string;
	title?: string;
	loadPage?: boolean;
}

export interface FreezeBackgroundOptions {
	minIdleMs?: number;
	now?: number;
}

export interface TabManagerOptions {
	fetch?: VirtualFetchTransport;
	homepageOptions?: StompHomepageOptions;
	onChange?: (event: TabChangeEvent) => void;
}

export interface TabChangeEvent {
	type:
		| 'create'
		| 'switch'
		| 'close'
		| 'navigate'
		| 'reload'
		| 'freeze'
		| 'unfreeze';
	tabId: string;
	url?: string;
}

interface InternalTab {
	readonly id: string;
	title: string;
	url: string;
	history: string[];
	historyIndex: number;
	state: TabState;
	frozen: boolean;
	frozenAt: number | null;
	readonly createdAt: number;
	lastActiveAt: number;
	page: VirtualPage | null;
	htmlCache: Map<string, string>;
}

function escapeHtml(text: string): string {
	const len = text.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		let rep: string;
		switch (text.charCodeAt(i)) {
			case 38:
				rep = '&amp;';
				break;
			case 60:
				rep = '&lt;';
				break;
			case 62:
				rep = '&gt;';
				break;
			case 34:
				rep = '&quot;';
				break;
			case 39:
				rep = '&#39;';
				break;
			default:
				continue;
		}
		out += text.slice(last, i) + rep;
		last = i + 1;
	}
	return last === 0 ? text : out + text.slice(last);
}

/** Generates the built-in HTML document for stomp://home. */
export function generateStompHomepageHtml(
	options: StompHomepageOptions = {},
): string {
	const title = escapeHtml(options.title ?? 'Stomp');
	const version = escapeHtml(options.version ?? '4.2.0');
	const mode = escapeHtml(options.mode ?? 'web');
	const aotLabel = options.aotEnabled === false ? 'off' : 'on';
	const jitLabel = options.jitEnabled === false ? 'off' : 'on';
	const bookmarks = options.bookmarks ?? [
		{ label: 'Example', url: 'https://example.com/' },
		{ label: 'MDN Web Docs', url: 'https://developer.mozilla.org/' },
		{ label: 'W3C Specs', url: 'https://www.w3.org/TR/' },
	];

	const bookmarkItems = bookmarks
		.map(
			(bm) =>
				`<li><a class="stomp-bookmark" href="${escapeHtml(bm.url)}">${escapeHtml(bm.label)}</a></li>`,
		)
		.join('');

	return [
		'<!DOCTYPE html>',
		'<html lang="en">',
		'<head>',
		'<meta charset="utf-8">',
		`<title>${title}</title>`,
		'<style>',
		':root{color-scheme:dark;font-family:system-ui,-apple-system,sans-serif;}',
		'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f1117;color:#e6edf3;}',
		'main{width:min(640px,92vw);padding:32px;border-radius:14px;background:#161b22;border:1px solid #30363d;}',
		'h1{margin:0 0 8px;font-size:28px;letter-spacing:-0.02em;}',
		'.meta{margin:0 0 20px;font-size:13px;color:#8b949e;}',
		'form{display:flex;gap:8px;margin-bottom:20px;}',
		'input[type="url"]{flex:1;padding:10px 12px;border-radius:8px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;font-size:15px;}',
		'button{padding:10px 16px;border-radius:8px;border:0;background:#2f81f7;color:#ffffff;font-weight:600;cursor:pointer;}',
		'ul{list-style:none;padding:0;margin:0;display:flex;flex-wrap:wrap;gap:10px;}',
		'a.stomp-bookmark{display:inline-block;padding:6px 12px;border-radius:6px;background:#21262d;color:#58a6ff;text-decoration:none;font-size:14px;}',
		'</style>',
		'</head>',
		'<body>',
		'<main id="stomp-home" data-stomp-home="true">',
		`<h1>${title}</h1>`,
		`<p class="meta">v${version} | mode: ${mode} | AOT: ${aotLabel} | JIT: ${jitLabel}</p>`,
		'<form id="stomp-omnibox" action="stomp://navigate" method="get">',
		'<input id="stomp-url-input" name="url" type="url" placeholder="Enter URL or search..." autocomplete="off">',
		'<button type="submit">Go</button>',
		'</form>',
		`<ul id="stomp-bookmarks">${bookmarkItems}</ul>`,
		'</main>',
		'</body>',
		'</html>',
	].join('');
}

function toPublicTab(tab: InternalTab): TabRecord {
	return {
		id: tab.id,
		title: tab.title,
		url: tab.url,
		history: [...tab.history],
		historyIndex: tab.historyIndex,
		state: tab.state,
		frozen: tab.frozen,
		frozenAt: tab.frozenAt,
		createdAt: tab.createdAt,
		lastActiveAt: tab.lastActiveAt,
		page: tab.page,
		get canGoBack() {
			return tab.historyIndex > 0;
		},
		get canGoForward() {
			return tab.historyIndex < tab.history.length - 1;
		},
	};
}

export class TabManager implements KernelSubsystem {
	readonly name = 'tabs';
	readonly version = '1.0.0';

	#tabs = new Map<string, InternalTab>();
	#activeTabId: string | null = null;
	#nextId = 1;
	#fetch?: VirtualFetchTransport;
	#homepageOptions: StompHomepageOptions;
	#onChange?: (event: TabChangeEvent) => void;
	#disposed = false;

	constructor(options: TabManagerOptions = {}) {
		this.#fetch = options.fetch;
		this.#homepageOptions = options.homepageOptions ?? {};
		this.#onChange = options.onChange;
	}

	get isDisposed(): boolean {
		return this.#disposed;
	}

	get count(): number {
		return this.#tabs.size;
	}

	init(ctx: SubsystemContext): void {
		this.#homepageOptions = {
			...this.#homepageOptions,
			mode: this.#homepageOptions.mode ?? ctx.mode,
			aotEnabled: this.#homepageOptions.aotEnabled ?? ctx.execution.aot,
			jitEnabled: this.#homepageOptions.jitEnabled ?? ctx.execution.jit,
		};
	}

	/** Creates a new tab, defaulting to stomp://home with generated HTML. */
	async createTab(options: CreateTabOptions = {}): Promise<TabRecord> {
		this.#assertAlive();
		const id = `tab-${this.#nextId++}`;
		const url = options.url ?? STOMP_HOMEPAGE_URL;
		const now = Date.now();
		const htmlCache = new Map<string, string>();

		const html =
			options.html ??
			(url === STOMP_HOMEPAGE_URL
				? generateStompHomepageHtml(this.#homepageOptions)
				: undefined);
		if (html !== undefined) {
			htmlCache.set(url, html);
		}

		const shouldLoad =
			options.loadPage !== false &&
			(html !== undefined || Boolean(this.#fetch));
		let page: VirtualPage | null = null;
		if (shouldLoad) {
			page = await this.#loadVirtualPage(id, url, html);
		}

		const title =
			options.title ??
			this.#extractTitle(page) ??
			(url === STOMP_HOMEPAGE_URL ? 'Stomp' : url);

		const makeActive = options.active !== false || this.#activeTabId === null;
		if (makeActive && this.#activeTabId !== null) {
			const prevActive = this.#tabs.get(this.#activeTabId);
			if (prevActive && prevActive.state === 'active') {
				prevActive.state = 'background';
			}
		}

		const tab: InternalTab = {
			id,
			title,
			url,
			history: [url],
			historyIndex: 0,
			state: makeActive ? 'active' : 'background',
			frozen: false,
			frozenAt: null,
			createdAt: now,
			lastActiveAt: now,
			page,
			htmlCache,
		};

		this.#tabs.set(id, tab);
		if (makeActive) {
			this.#activeTabId = id;
		}
		this.#emit('create', id, url);
		return toPublicTab(tab);
	}

	/** Switches focus to an existing tab, unfreezing it if previously frozen. */
	switchTab(tabId: string): TabRecord {
		this.#assertAlive();
		const target = this.#requireTab(tabId);

		if (this.#activeTabId && this.#activeTabId !== tabId) {
			const prev = this.#tabs.get(this.#activeTabId);
			if (prev && prev.state === 'active') {
				prev.state = 'background';
			}
		}

		const wasFrozen = target.frozen;
		target.frozen = false;
		target.frozenAt = null;
		target.state = 'active';
		target.lastActiveAt = Date.now();
		this.#activeTabId = tabId;

		if (wasFrozen) {
			this.#emit('unfreeze', tabId, target.url);
		}
		this.#emit('switch', tabId, target.url);
		return toPublicTab(target);
	}

	/** Closes a tab, deterministically disposing its VirtualPage. */
	closeTab(tabId: string): boolean {
		this.#assertAlive();
		const tab = this.#tabs.get(tabId);
		if (!tab) return false;

		if (tab.page && !tab.page.isDisposed) {
			tab.page.dispose();
		}
		tab.page = null;
		tab.state = 'closed';
		tab.htmlCache.clear();
		this.#tabs.delete(tabId);

		if (this.#activeTabId === tabId) {
			this.#activeTabId = null;
			// Activate the most recently active remaining tab, if any.
			let best: InternalTab | null = null;
			for (const candidate of this.#tabs.values()) {
				if (!best || candidate.lastActiveAt >= best.lastActiveAt) {
					best = candidate;
				}
			}
			if (best) {
				best.frozen = false;
				best.frozenAt = null;
				best.state = 'active';
				best.lastActiveAt = Date.now();
				this.#activeTabId = best.id;
			}
		}

		this.#emit('close', tabId, tab.url);
		return true;
	}

	/** Navigates a tab to a new URL, pushing a history entry and replacing its VirtualPage. */
	async navigate(
		tabId: string,
		url: string,
		options: NavigateOptions = {},
	): Promise<TabRecord> {
		this.#assertAlive();
		const tab = this.#requireTab(tabId);

		if (tab.frozen) {
			tab.frozen = false;
			tab.frozenAt = null;
			tab.state = this.#activeTabId === tabId ? 'active' : 'background';
		}

		tab.history = tab.history.slice(0, tab.historyIndex + 1);
		tab.history.push(url);
		tab.historyIndex = tab.history.length - 1;
		tab.url = url;

		const html =
			options.html ??
			(url === STOMP_HOMEPAGE_URL
				? generateStompHomepageHtml(this.#homepageOptions)
				: undefined);
		if (html !== undefined) {
			tab.htmlCache.set(url, html);
		}

		await this.#replacePage(tab, url, html, options.loadPage !== false);
		tab.title =
			options.title ??
			this.#extractTitle(tab.page) ??
			(url === STOMP_HOMEPAGE_URL ? 'Stomp' : url);

		this.#emit('navigate', tabId, url);
		return toPublicTab(tab);
	}

	/** Reloads the current URL of a tab. */
	async reload(tabId: string): Promise<TabRecord> {
		this.#assertAlive();
		const tab = this.#requireTab(tabId);
		const cachedHtml =
			tab.htmlCache.get(tab.url) ??
			(tab.url === STOMP_HOMEPAGE_URL
				? generateStompHomepageHtml(this.#homepageOptions)
				: undefined);

		await this.#replacePage(tab, tab.url, cachedHtml, true);
		tab.title =
			this.#extractTitle(tab.page) ??
			(tab.url === STOMP_HOMEPAGE_URL ? 'Stomp' : tab.url);

		this.#emit('reload', tabId, tab.url);
		return toPublicTab(tab);
	}

	/** Navigates one step back in the tab's session history. */
	async back(tabId: string): Promise<boolean> {
		this.#assertAlive();
		const tab = this.#requireTab(tabId);
		if (tab.historyIndex <= 0) return false;
		tab.historyIndex--;
		tab.url = tab.history[tab.historyIndex];
		await this.reload(tabId);
		return true;
	}

	/** Navigates one step forward in the tab's session history. */
	async forward(tabId: string): Promise<boolean> {
		this.#assertAlive();
		const tab = this.#requireTab(tabId);
		if (tab.historyIndex >= tab.history.length - 1) return false;
		tab.historyIndex++;
		tab.url = tab.history[tab.historyIndex];
		await this.reload(tabId);
		return true;
	}

	/**
	 * Freezes eligible background tabs to reduce idle memory and CPU usage.
	 * Returns the IDs of tabs frozen by this call.
	 */
	freezeBackgroundTabs(options: FreezeBackgroundOptions = {}): string[] {
		this.#assertAlive();
		const now = options.now ?? Date.now();
		const minIdleMs = options.minIdleMs ?? 0;
		const frozenIds: string[] = [];

		for (const tab of this.#tabs.values()) {
			if (tab.id === this.#activeTabId) continue;
			if (tab.state === 'closed' || tab.frozen) continue;
			if (now - tab.lastActiveAt < minIdleMs) continue;

			tab.frozen = true;
			tab.state = 'frozen';
			tab.frozenAt = now;
			frozenIds.push(tab.id);
			this.#emit('freeze', tab.id, tab.url);
		}

		return frozenIds;
	}

	/** Returns the currently active tab, or null if no tabs exist. */
	getActiveTab(): TabRecord | null {
		if (!this.#activeTabId) return null;
		const tab = this.#tabs.get(this.#activeTabId);
		return tab ? toPublicTab(tab) : null;
	}

	/** Returns a tab snapshot by ID, or undefined if not found. */
	getTab(tabId: string): TabRecord | undefined {
		const tab = this.#tabs.get(tabId);
		return tab ? toPublicTab(tab) : undefined;
	}

	/** Lists all open tabs in creation order. */
	listTabs(): TabRecord[] {
		const out = new Array<TabRecord>(this.#tabs.size);
		let i = 0;
		for (const tab of this.#tabs.values()) {
			out[i++] = toPublicTab(tab);
		}
		return out;
	}

	/** Deterministically disposes every tab and its VirtualPage. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const tab of this.#tabs.values()) {
			if (tab.page && !tab.page.isDisposed) {
				tab.page.dispose();
			}
			tab.page = null;
			tab.state = 'closed';
			tab.htmlCache.clear();
		}
		this.#tabs.clear();
		this.#activeTabId = null;
	}

	async #replacePage(
		tab: InternalTab,
		url: string,
		html: string | undefined,
		loadPage: boolean,
	): Promise<void> {
		if (tab.page && !tab.page.isDisposed) {
			tab.page.dispose();
		}
		tab.page = null;
		if (loadPage && (html !== undefined || Boolean(this.#fetch))) {
			tab.page = await this.#loadVirtualPage(tab.id, url, html);
		}
	}

	async #loadVirtualPage(
		tabId: string,
		url: string,
		html?: string,
	): Promise<VirtualPage> {
		return createVirtualPage(url, {
			html,
			fetch: this.#fetch,
			instanceId: `${tabId}-${Date.now()}`,
		});
	}

	#extractTitle(page: VirtualPage | null): string | null {
		if (!page || page.isDisposed) return null;
		const titleEl = page.querySelector('title');
		const text = titleEl?.textContent.trim();
		return text || null;
	}

	#requireTab(tabId: string): InternalTab {
		const tab = this.#tabs.get(tabId);
		if (!tab) {
			throw new Error(`Tab '${tabId}' does not exist`);
		}
		return tab;
	}

	#emit(type: TabChangeEvent['type'], tabId: string, url?: string): void {
		this.#onChange?.({ type, tabId, url });
	}

	#assertAlive(): void {
		if (this.#disposed) {
			throw new Error('TabManager has been disposed');
		}
	}
}
