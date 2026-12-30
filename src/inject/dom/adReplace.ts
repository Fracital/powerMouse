// Deferred ad-slot scanner and closed-ShadowRoot replacement manager for
// AdblockOptions.mode = 'replace' (loaded only on top-level proxied documents
// when 'replace' mode is active; zero bytes in the base document bundle).
//
// Top-level code reads no globals (constants and functions only) so this file
// can be evaluated lazily after page scripts have run.
import type { AdSlotKind, AdSlotMountOptions } from '../../blocker/types';
import type { Natives } from './modules/Adblock';

export interface AdReplaceController {
	/** notify the scanner of new hide selectors added to the cosmetic sheet */
	addSelectors(selectors: string[]): void;
	/** trigger a scan pass (e.g. after DOM mutations settle) */
	scan(): void;
	/** handle a host command (`mount`, `reveal`, `collapse`) from the MessagePort */
	command(msg: AdReplaceCommand): void;
	/** tear down every replacement overlay and stop scanning */
	destroy(): void;
}

export type AdReplaceCommand =
	| {
			type: 'mount';
			slotId: string;
			url: string;
			options?: AdSlotMountOptions;
	  }
	| {
			type: 'ensureFrame';
			slotId: string;
			key: string;
			options?: AdSlotMountOptions;
	  }
	| {
			type: 'ensureShadowHost';
			slotId: string;
			key: string;
			options?: AdSlotMountOptions;
	  }
	| { type: 'reveal'; slotId: string }
	| { type: 'collapse'; slotId: string };

export interface AdSlotDiscovered {
	type: 'slot';
	slotId: string;
	kind: AdSlotKind;
	width: number;
	height: number;
	source: 'cosmetic' | 'shim';
}

const SKIP_TAGS: Record<string, 1> = {
	__proto__: null,
	HTML: 1,
	HEAD: 1,
	BODY: 1,
	MAIN: 1,
	ARTICLE: 1,
	NAV: 1,
	HEADER: 1,
	FOOTER: 1,
	FORM: 1,
	DIALOG: 1,
	VIDEO: 1,
	AUDIO: 1,
	SCRIPT: 1,
	STYLE: 1,
	LINK: 1,
	META: 1,
	NOSCRIPT: 1,
	TEMPLATE: 1,
	TABLE: 1,
	THEAD: 1,
	TBODY: 1,
	TR: 1,
	TD: 1,
	TH: 1,
	UL: 1,
	OL: 1,
	LI: 1,
	P: 1,
	H1: 1,
	H2: 1,
	H3: 1,
	H4: 1,
	H5: 1,
	H6: 1,
	SPAN: 1,
	A: 1,
	IMG: 1,
	SVG: 1,
	CANVAS: 1,
	IFRAME: 1,
	BUTTON: 1,
	INPUT: 1,
	SELECT: 1,
	TEXTAREA: 1,
} as unknown as Record<string, 1>;

const EMPTY: [] = [];
const POSITION_ARG: [string] = ['position'];
const WIDTH_ARG: [string] = ['width'];
const MIN_WIDTH_ARG: [string] = ['min-width'];
const HEIGHT_ARG: [string] = ['height'];
const MIN_HEIGHT_ARG: [string] = ['min-height'];
const DISPLAY_ARG: [string] = ['display'];
const VISIBILITY_ARG: [string] = ['visibility'];
const ID_ARG: [string] = ['id'];
const CLASS_ARG: [string] = ['class'];
const ROLE_ARG: [string] = ['role'];
const ARIA_LABEL_ARG: [string] = ['aria-label'];
const SIZE_ARG: [string] = ['data-stomp-ad-size'];
const SEMANTIC_ARG: [string] = ['article,main,video,form'];

const JUNK_PATTERN =
	/\b(?:modal|popup|popunder|overlay|interstitial|paywall|admiral|anti[-_]?adblock|adblock|cookie|consent|gdpr|cmp|video[-_]?ad|ytp[-_]?ad|player[-_]?ad|preroll|midroll|lightbox|backdrop|toast|snackbar|drawer|dialog|alert)\b/i;

const SIZE_ATTR = /^(\d{2,4})x(\d{2,4})$/i;
const MAX_CONTENT_TEXT = 180;
const SCAN_DEBOUNCE_MS = 25;
const SELECTOR_BATCH = 48;

interface IabSlot {
	kind: AdSlotKind;
	width: number;
	height: number;
}

/** Map declared or inferred container dimensions to a standard IAB display slot. */
export function matchIabSlot(
	width: number,
	height: number,
	viewportWidth: number,
): IabSlot | null {
	if (!Number.isFinite(width) || width < 120) return null;
	const h = Number.isFinite(height) && height > 0 ? height : 0;
	if (viewportWidth > 0 && viewportWidth < 500) {
		if (width >= 300 && h >= 200)
			return { kind: 'medium-rect', width: 300, height: 250 };
		if (width >= 300) return { kind: 'mobile-banner', width: 320, height: 50 };
		return null;
	}
	if (width >= 970 && (h === 0 || h >= 200))
		return { kind: 'billboard', width: 970, height: 250 };
	if (width >= 728 && (h === 0 || h <= 160))
		return { kind: 'leaderboard', width: 728, height: 90 };
	if (width >= 728 && h > 160)
		return { kind: 'billboard', width: 970, height: 250 };
	if (width >= 300 && width <= 420 && h >= 500)
		return { kind: 'half-page', width: 300, height: 600 };
	if (width >= 336 && width < 728 && (h === 0 || h >= 240))
		return { kind: 'large-rect', width: 336, height: 280 };
	if (width >= 300 && width < 728)
		return { kind: 'medium-rect', width: 300, height: 250 };
	if (width >= 160 && width < 300 && (h === 0 || h >= 400))
		return { kind: 'skyscraper', width: 160, height: 600 };
	return null;
}

interface SlotRecord {
	slotId: string;
	origin: Element;
	kind: AdSlotKind;
	width: number;
	height: number;
	host: HTMLElement | null;
	revealed: boolean;
}

export interface AdSlotVisibility {
	type: 'visibility';
	hidden: boolean;
}

export interface AdSlotEnsureFrameResult {
	type: 'ensureFrameResult';
	slotId: string;
	key: string;
	ok: boolean;
}

export type AdReplaceEvent =
	AdSlotDiscovered | AdSlotVisibility | AdSlotEnsureFrameResult;

export function createAdReplace(
	natives: Natives,
	global: typeof globalThis,
	document: Document,
	maxSlots: number,
	initialSelectors: string[],
	queryAll: (root: Document | Element, selector: string) => Element[],
	deobfuscateAttr: ((name: string, value: string) => string) | undefined,
	ownCallback: (fn: () => void) => () => void,
	emit: (msg: AdReplaceEvent) => void,
	lazyMount = false,
): AdReplaceController {
	let destroyed = false;
	const selectors = new Set<string>(initialSelectors);
	const claimed = new WeakSet<Element>();
	const rejected = new WeakSet<Element>();
	const slots = new Map<string, SlotRecord>();
	let nextId = 1;
	let scanTimer: number | null = null;
	// Lazy viewport gating: wait until the slot's visible container scrolls
	// within 200px of the viewport before emitting 'adslot' to the host.
	const pendingLazy = new Map<Element, AdSlotDiscovered[]>();
	let lazyObserver: IntersectionObserver | null = null;
	if (lazyMount && typeof global.IntersectionObserver === 'function') {
		try {
			lazyObserver = new global.IntersectionObserver(
				(entries) => {
					if (destroyed) return;
					for (let i = 0; i < entries.length; i++) {
						const entry = entries[i]!;
						if (!entry.isIntersecting) continue;
						const target = entry.target;
						const msgs = pendingLazy.get(target);
						if (!msgs) continue;
						pendingLazy.delete(target);
						lazyObserver?.unobserve(target);
						for (let j = 0; j < msgs.length; j++) {
							const msg = msgs[j]!;
							if (slots.has(msg.slotId)) emit(msg);
						}
					}
				},
				{ rootMargin: '200px' },
			);
		} catch {
			lazyObserver = null;
		}
	}

	const attr = (el: Element, arg: [string]): string | null => {
		const raw = Reflect.apply(natives.getAttribute, el, arg) as string | null;
		return raw && deobfuscateAttr ? deobfuscateAttr(arg[0], raw) : raw;
	};

	const tagOf = (el: Element): string =>
		String(Reflect.apply(natives.tagName, el, EMPTY) || '').toUpperCase();

	const parentOf = (el: Element): Element | null =>
		Reflect.apply(natives.parentElement, el, EMPTY) as Element | null;

	const connected = (el: Element): boolean =>
		Boolean(Reflect.apply(natives.isConnected, el, EMPTY));

	const contains = (outer: Element, inner: Element): boolean =>
		Boolean(Reflect.apply(natives.contains, outer, [inner]));

	const hasAny = (el: Element, arg: [string]): boolean =>
		Reflect.apply(natives.elementQueryOne, el, arg) !== null;

	const setStyleProp = (el: Element, prop: string, val: string, imp = '') => {
		const style = natives.styleOf(el);
		if (style) Reflect.apply(natives.setProperty, style, [prop, val, imp]);
	};

	const isJunkOrContent = (
		el: Element,
		vpWidth: number,
		vpHeight: number,
		rectOf: (node: Element) => DOMRect,
		csOf: (node: Element) => CSSStyleDeclaration | null,
	): boolean => {
		const tag = tagOf(el);
		if (SKIP_TAGS[tag] === 1) return true;
		const id = attr(el, ID_ARG);
		if (id && JUNK_PATTERN.test(id)) return true;
		const cls = attr(el, CLASS_ARG);
		if (cls && JUNK_PATTERN.test(cls)) return true;
		const role = attr(el, ROLE_ARG);
		if (role && JUNK_PATTERN.test(role)) return true;
		const label = attr(el, ARIA_LABEL_ARG);
		if (label && JUNK_PATTERN.test(label)) return true;
		// Never replace containers holding semantic content or video players
		if (hasAny(el, SEMANTIC_ARG)) return true;
		const text = String(
			Reflect.apply(natives.textContent, el, EMPTY) || '',
		).trim();
		if (text.length > MAX_CONTENT_TEXT) return true;
		// Check computed style for fixed fullscreen overlays (including display:none)
		const cs = csOf(el);
		if (cs) {
			const pos = Reflect.apply(natives.getPropertyValue, cs, POSITION_ARG);
			if (pos === 'fixed') {
				const cw = parseFloat(
					String(Reflect.apply(natives.getPropertyValue, cs, WIDTH_ARG) || ''),
				);
				const ch = parseFloat(
					String(Reflect.apply(natives.getPropertyValue, cs, HEIGHT_ARG) || ''),
				);
				const r = cw > 0 && ch > 0 ? { width: cw, height: ch } : rectOf(el);
				if (r.width >= vpWidth * 0.4 && r.height >= vpHeight * 0.4) return true;
			}
		}
		return false;
	};

	const hasClaimedAncestorOrDescendant = (el: Element): boolean => {
		if (claimed.has(el)) return true;
		for (const rec of slots.values())
			if (contains(rec.origin, el) || contains(el, rec.origin)) return true;
		return false;
	};

	const measureSlot = (
		el: Element,
		vpWidth: number,
		rectOf: (node: Element) => DOMRect,
		csOf: (node: Element) => CSSStyleDeclaration | null,
	): IabSlot | null => {
		const explicit = attr(el, SIZE_ARG);
		if (explicit) {
			const m = SIZE_ATTR.exec(explicit.trim());
			if (m) {
				const w = Number(m[1]);
				const h = Number(m[2]);
				const matched = matchIabSlot(w, h, vpWidth);
				if (matched) return { ...matched, width: w, height: h };
			}
		}
		let w = 0;
		let h = 0;
		const style = natives.styleOf(el);
		if (style) {
			const sw = parseFloat(
				String(
					Reflect.apply(natives.getPropertyValue, style, WIDTH_ARG) ||
						Reflect.apply(natives.getPropertyValue, style, MIN_WIDTH_ARG) ||
						'',
				),
			);
			const sh = parseFloat(
				String(
					Reflect.apply(natives.getPropertyValue, style, HEIGHT_ARG) ||
						Reflect.apply(natives.getPropertyValue, style, MIN_HEIGHT_ARG) ||
						'',
				),
			);
			if (Number.isFinite(sw) && sw > 0) w = sw;
			if (Number.isFinite(sh) && sh > 0) h = sh;
		}
		if (!w || !h) {
			const cs = csOf(el);
			if (cs) {
				if (!w) {
					const cw = parseFloat(
						String(
							Reflect.apply(natives.getPropertyValue, cs, WIDTH_ARG) || '',
						),
					);
					if (Number.isFinite(cw) && cw >= 120) {
						w = cw;
					} else {
						const cmw = parseFloat(
							String(
								Reflect.apply(natives.getPropertyValue, cs, MIN_WIDTH_ARG) ||
									'',
							),
						);
						if (Number.isFinite(cmw) && cmw >= 120) w = cmw;
					}
				}
				if (!h) {
					const ch = parseFloat(
						String(
							Reflect.apply(natives.getPropertyValue, cs, HEIGHT_ARG) || '',
						),
					);
					if (Number.isFinite(ch) && ch > 0) {
						h = ch;
					} else {
						const cmh = parseFloat(
							String(
								Reflect.apply(natives.getPropertyValue, cs, MIN_HEIGHT_ARG) ||
									'',
							),
						);
						if (Number.isFinite(cmh) && cmh > 0) h = cmh;
					}
				}
			}
		}
		if (!w) {
			const r = rectOf(el);
			if (r.width >= 120) {
				w = r.width;
				if (!h && r.height > 0) h = r.height;
			}
		}
		if (!w) {
			let p = parentOf(el);
			for (let depth = 0; p && depth < 4; depth++, p = parentOf(p)) {
				const pr = rectOf(p);
				if (pr.width >= 160) {
					w = pr.width;
					if (!h && pr.height >= 40) h = pr.height;
					break;
				}
			}
		}
		return matchIabSlot(w, h, vpWidth);
	};

	const hasHiddenAncestor = (
		el: Element,
		csOf: (node: Element) => CSSStyleDeclaration | null,
	): boolean => {
		let p = parentOf(el);
		for (let depth = 0; p && depth < 5; depth++, p = parentOf(p)) {
			const cs = csOf(p);
			if (!cs) continue;
			const disp = String(
				Reflect.apply(natives.getPropertyValue, cs, DISPLAY_ARG) || '',
			);
			if (disp === 'none') return true;
			const vis = String(
				Reflect.apply(natives.getPropertyValue, cs, VISIBILITY_ARG) || '',
			);
			if (vis === 'hidden') return true;
		}
		return false;
	};

	const collapseSlot = (record: SlotRecord) => {
		record.revealed = false;
		if (record.host) {
			try {
				Reflect.apply(natives.remove, record.host, EMPTY);
			} catch {
				// already detached
			}
			record.host = null;
		}
	};

	// Cache failed measureSlot() attempts per element so hidden non-slot nodes
	// are not re-measured with getComputedStyle + getBoundingClientRect forever.
	const measureMisses = new WeakMap<Element, number>();
	let scanCount = 0;

	const claimCandidate = (
		el: Element,
		source: 'cosmetic' | 'shim',
		vpWidth: number,
		vpHeight: number,
		rectOf: (node: Element) => DOMRect,
		csOf: (node: Element) => CSSStyleDeclaration | null,
	) => {
		if (destroyed || slots.size >= maxSlots) return;
		if (claimed.has(el) || rejected.has(el)) return;
		if (!parentOf(el)) return;
		if (hasClaimedAncestorOrDescendant(el)) return;
		if (source === 'cosmetic') {
			if (isJunkOrContent(el, vpWidth, vpHeight, rectOf, csOf)) {
				rejected.add(el);
				return;
			}
			// Skip slots nested inside a hidden ancestor wrapper so we do not
			// mount an invisible creative that wastes a maxSlots entry.
			if (hasHiddenAncestor(el, csOf)) return;
		}
		const measured = measureSlot(el, vpWidth, rectOf, csOf);
		if (!measured) {
			// Do not permanently reject while stylesheets are still loading.
			if (document.readyState !== 'loading') {
				const misses = (measureMisses.get(el) ?? 0) + 1;
				if (misses >= 2) rejected.add(el);
				else measureMisses.set(el, misses);
			}
			return;
		}
		claimed.add(el);
		const slotId = `stomp-slot-${nextId++}`;
		const record: SlotRecord = {
			slotId,
			origin: el,
			kind: measured.kind,
			width: measured.width,
			height: measured.height,
			host: null,
			revealed: false,
		};
		slots.set(slotId, record);
		const discovered: AdSlotDiscovered = {
			type: 'slot',
			slotId,
			kind: measured.kind,
			width: measured.width,
			height: measured.height,
			source,
		};
		if (lazyObserver) {
			// Observe the nearest visible parent since `el` itself is display:none.
			const observeTarget = parentOf(el) ?? el;
			const list = pendingLazy.get(observeTarget);
			if (list) list.push(discovered);
			else {
				pendingLazy.set(observeTarget, [discovered]);
				lazyObserver.observe(observeTarget);
			}
		} else {
			emit(discovered);
		}
	};

	let cachedChunks: string[] | null = null;
	const getChunks = (): string[] => {
		if (cachedChunks) return cachedChunks;
		const list = [...selectors];
		const out: string[] = [];
		for (let i = 0; i < list.length; i += SELECTOR_BATCH) {
			out.push(list.slice(i, i + SELECTOR_BATCH).join(','));
		}
		cachedChunks = out;
		return out;
	};

	const queryBatched = (visit: (el: Element) => void) => {
		const chunks = getChunks();
		for (let i = 0; i < chunks.length && slots.size < maxSlots; i++) {
			const joined = chunks[i]!;
			try {
				const matched = queryAll(document, joined);
				for (const el of matched) {
					if (slots.size >= maxSlots) return;
					visit(el);
				}
			} catch {
				// One bad selector in the chunk: fall back per-selector and drop invalid ones
				const list = [...selectors];
				const start = i * SELECTOR_BATCH;
				const chunk = list.slice(start, start + SELECTOR_BATCH);
				let dropped = false;
				for (const sel of chunk) {
					if (slots.size >= maxSlots) return;
					try {
						for (const el of queryAll(document, sel)) {
							if (slots.size >= maxSlots) return;
							visit(el);
						}
					} catch {
						selectors.delete(sel);
						dropped = true;
					}
				}
				if (dropped) cachedChunks = null;
			}
		}
	};

	// Collect detached slots without mutating the DOM immediately when called
	// before layout reads (prevents write-then-read forced synchronous layout).
	const pruneDisconnected = (deferRemove?: HTMLElement[]): boolean => {
		let pruned = false;
		for (const [id, rec] of slots) {
			if (!connected(rec.origin) || (rec.host && !connected(rec.host))) {
				if (deferRemove && rec.host) {
					rec.revealed = false;
					deferRemove.push(rec.host);
					rec.host = null;
				} else {
					collapseSlot(rec);
				}
				slots.delete(id);
				pruned = true;
			}
		}
		if (pruned) scanCount = 0;
		return pruned;
	};

	const runScan = () => {
		scanTimer = null;
		if (destroyed || document.hidden) return;
		scanCount++;
		// Prune slots whose origin or host was unmounted by React/Next.js hydration,
		// deferring host DOM removal until after layout reads finish.
		const pendingRemovals: HTMLElement[] = [];
		pruneDisconnected(pendingRemovals);
		if (slots.size < maxSlots) {
			const vpWidth = global.innerWidth || 1280;
			const vpHeight = global.innerHeight || 800;
			const rectCache = new Map<Element, DOMRect>();
			const rectOf = (node: Element): DOMRect => {
				let r = rectCache.get(node);
				if (!r) {
					r = Reflect.apply(
						natives.getBoundingClientRect,
						node,
						EMPTY,
					) as DOMRect;
					rectCache.set(node, r);
				}
				return r;
			};
			const csCache = new Map<Element, CSSStyleDeclaration | null>();
			const csOf = (node: Element): CSSStyleDeclaration | null => {
				if (csCache.has(node)) return csCache.get(node)!;
				let cs: CSSStyleDeclaration | null = null;
				try {
					cs = Reflect.apply(natives.getComputedStyle, global, [
						node,
					]) as CSSStyleDeclaration;
				} catch {
					// ignore
				}
				csCache.set(node, cs);
				return cs;
			};
			// 1. Explicit host SDK shim slots take priority
			for (const el of queryAll(document, '[data-stomp-ad-slot]')) {
				if (slots.size >= maxSlots) break;
				claimCandidate(el, 'shim', vpWidth, vpHeight, rectOf, csOf);
			}
			// 2. Cosmetic selectors matched by uBlock Origin (batched to avoid O(S*DOM))
			if (selectors.size && slots.size < maxSlots) {
				queryBatched((el) =>
					claimCandidate(el, 'cosmetic', vpWidth, vpHeight, rectOf, csOf),
				);
			}
		}
		for (let i = 0; i < pendingRemovals.length; i++) {
			try {
				Reflect.apply(natives.remove, pendingRemovals[i]!, EMPTY);
			} catch {
				// already detached
			}
		}
	};

	const scheduleScan = () => {
		if (destroyed || scanTimer !== null) return;
		// Even when at maxSlots, check if React/SPA hydration detached any
		// previously claimed origin/host so replacement slots can re-claim.
		if (slots.size >= maxSlots && !pruneDisconnected()) return;
		// Progressive backoff after initial page load scans so dynamic SPAs
		// do not run full-DOM cosmetic queries 6x/sec forever on low-spec devices.
		const delay =
			scanCount < 3
				? SCAN_DEBOUNCE_MS
				: scanCount < 8
					? 500
					: Math.min(3000, 1000 + (scanCount - 8) * 500);
		scanTimer = Reflect.apply(natives.setTimeout, global, [
			ownCallback(runScan),
			delay,
		]) as number;
	};

	// Walk up ancestors (up to 4 levels) so if uBlock hides an outer ad wrapper
	// (e.g. <aside class="ad-wrap"> around <div class="ad-config-wrap">), we
	// mount our replacement host outside the hidden wrapper instead of inside it.
	const visibleAnchor = (origin: Element): Element => {
		let anchor = origin;
		let p = parentOf(origin);
		for (let depth = 0; p && depth < 4; depth++, p = parentOf(p)) {
			const tag = tagOf(p);
			if (tag === 'BODY' || tag === 'HTML' || tag === 'MAIN') break;
			try {
				const cs = Reflect.apply(natives.getComputedStyle, global, [
					p,
				]) as CSSStyleDeclaration;
				const disp = String(
					Reflect.apply(natives.getPropertyValue, cs, DISPLAY_ARG) || '',
				);
				if (disp === 'none' && parentOf(p)) anchor = p;
			} catch {
				break;
			}
		}
		return anchor;
	};

	const revealHost = (record: SlotRecord) => {
		if (destroyed || !record.host || record.revealed) return;
		record.revealed = true;
		const anchor = visibleAnchor(record.origin);
		if (
			anchor !== record.origin &&
			parentOf(record.host) !== parentOf(anchor)
		) {
			try {
				Reflect.apply(natives.insertAdjacentElement, anchor, [
					'afterend',
					record.host,
				]);
			} catch {
				// ignore
			}
		}
		setStyleProp(record.host, 'position', 'static', 'important');
		setStyleProp(record.host, 'left', 'auto', 'important');
		setStyleProp(record.host, 'top', 'auto', 'important');
		setStyleProp(record.host, 'opacity', '1', 'important');
		setStyleProp(record.host, 'pointer-events', 'auto', 'important');
		setStyleProp(record.host, 'display', 'block', 'important');
		setStyleProp(record.host, 'width', `${record.width}px`, 'important');
		setStyleProp(record.host, 'height', `${record.height}px`, 'important');
		setStyleProp(record.host, 'max-width', '100%', 'important');
		setStyleProp(record.host, 'margin', '8px auto', 'important');
	};

	const mountShadowHost = (
		record: SlotRecord,
		options?: AdSlotMountOptions,
	): HTMLElement | null => {
		if (destroyed) return null;
		if (!connected(record.origin) || !parentOf(record.origin)) {
			collapseSlot(record);
			slots.delete(record.slotId);
			scanCount = 0;
			scheduleScan();
			return null;
		}
		collapseSlot(record);
		if (options?.width && options.width > 0) record.width = options.width;
		if (options?.height && options.height > 0) record.height = options.height;
		const host = Reflect.apply(natives.createElement, document, [
			'div',
		]) as HTMLElement;
		setStyleProp(host, 'all', 'initial', 'important');
		setStyleProp(host, 'display', 'block', 'important');
		setStyleProp(host, 'position', 'static', 'important');
		setStyleProp(host, 'max-width', '100%', 'important');
		setStyleProp(host, 'margin', '8px auto', 'important');
		setStyleProp(host, 'width', `${record.width}px`, 'important');
		setStyleProp(host, 'height', `${record.height}px`, 'important');
		setStyleProp(host, 'box-sizing', 'border-box', 'important');
		setStyleProp(host, 'overflow', 'hidden', 'important');
		setStyleProp(host, 'contain', 'layout style paint', 'important');
		if (options?.waitForReady) {
			setStyleProp(host, 'opacity', '0', 'important');
			setStyleProp(host, 'pointer-events', 'none', 'important');
		}
		const anchor = visibleAnchor(record.origin);
		Reflect.apply(natives.insertAdjacentElement, anchor, ['afterend', host]);
		record.host = host;
		if (!options?.waitForReady) record.revealed = true;
		return host;
	};

	const mountSlot = (
		record: SlotRecord,
		url: string,
		options?: AdSlotMountOptions,
	): HTMLIFrameElement | null => {
		if (destroyed) return null;
		if (!connected(record.origin) || !parentOf(record.origin)) {
			collapseSlot(record);
			slots.delete(record.slotId);
			scanCount = 0;
			scheduleScan();
			return null;
		}
		collapseSlot(record);
		if (options?.width && options.width > 0) record.width = options.width;
		if (options?.height && options.height > 0) record.height = options.height;
		// Insert a separate sibling host with a closed ShadowRoot so we never
		// mutate or delete the page's own ad slot DOM (keeps anti-adblockers asleep).
		// Keep the host out of normal document flow (zero blank hole!) with its
		// real WxH dimensions offscreen until load/reveal so Chromium fetches the
		// iframe immediately and creative scripts inside measure the true WxH.
		const host = Reflect.apply(natives.createElement, document, [
			'div',
		]) as HTMLElement;
		setStyleProp(host, 'all', 'initial', 'important');
		setStyleProp(host, 'display', 'block', 'important');
		if (options?.waitForReady) {
			// Keep waitForReady hosts in normal document flow at real slot dimensions
			// (opacity: 0; pointer-events: none) so IntersectionObserver inside
			// Prebid/GPT/RevIQ ad tags reports intersecting and triggers auctions.
			setStyleProp(host, 'position', 'static', 'important');
			setStyleProp(host, 'left', 'auto', 'important');
			setStyleProp(host, 'top', 'auto', 'important');
			setStyleProp(host, 'max-width', '100%', 'important');
			setStyleProp(host, 'margin', '8px auto', 'important');
		} else {
			setStyleProp(host, 'position', 'fixed', 'important');
			setStyleProp(host, 'left', '-9999px', 'important');
			setStyleProp(host, 'top', '0', 'important');
		}
		setStyleProp(host, 'width', `${record.width}px`, 'important');
		setStyleProp(host, 'height', `${record.height}px`, 'important');
		setStyleProp(host, 'opacity', '0', 'important');
		setStyleProp(host, 'pointer-events', 'none', 'important');
		setStyleProp(host, 'box-sizing', 'border-box', 'important');
		setStyleProp(host, 'overflow', 'hidden', 'important');
		setStyleProp(host, 'contain', 'layout style', 'important');

		const shadow = Reflect.apply(natives.attachShadow, host, [
			{ mode: 'closed' },
		]) as ShadowRoot;
		const iframe = Reflect.apply(natives.createElement, document, [
			'iframe',
		]) as HTMLIFrameElement;
		setStyleProp(iframe, 'border', '0', 'important');
		setStyleProp(iframe, 'width', '100%', 'important');
		setStyleProp(iframe, 'height', '100%', 'important');
		setStyleProp(iframe, 'display', 'block', 'important');
		Reflect.apply(natives.setAttribute, iframe, ['scrolling', 'no']);
		if (options?.sandbox)
			Reflect.apply(natives.setAttribute, iframe, ['sandbox', options.sandbox]);

		if (url && !options?.waitForReady) {
			Reflect.apply(natives.addEventListener, iframe, [
				'load',
				ownCallback(() => revealHost(record)),
				{ once: true },
			]);
		}
		if (url) {
			// Set src through the pristine native HTMLIFrameElement.prototype.src
			// setter so STomp's DOM hooks never rewrite the host's first-party ad URL.
			Reflect.apply(natives.iframeSrcSet, iframe, [url]);
		}
		Reflect.apply(natives.appendChild, shadow, [iframe]);
		const anchor = visibleAnchor(record.origin);
		Reflect.apply(natives.insertAdjacentElement, anchor, ['afterend', host]);
		record.host = host;
		if (!url && options?.waitForReady === false) revealHost(record);
		return iframe;
	};

	// Rescan when stylesheets finish loading so slots that measured 0x0 during
	// early parse get discovered promptly.
	const onReady = ownCallback(() => {
		if (destroyed) return;
		scanCount = 0;
		scheduleScan();
	});
	if (document.readyState === 'loading') {
		Reflect.apply(natives.addEventListener, document, [
			'DOMContentLoaded',
			onReady,
			{ once: true },
		]);
	}
	if (document.readyState !== 'complete') {
		Reflect.apply(natives.addEventListener, global, [
			'load',
			onReady,
			{ once: true },
		]);
	}

	const onVisibility = ownCallback(() => {
		if (destroyed) return;
		emit({ type: 'visibility', hidden: Boolean(document.hidden) });
		if (!document.hidden && slots.size < maxSlots) scheduleScan();
	});
	Reflect.apply(natives.addEventListener, document, [
		'visibilitychange',
		onVisibility,
	]);

	const destroy = () => {
		if (destroyed) return;
		destroyed = true;
		if (scanTimer !== null) {
			Reflect.apply(natives.clearTimeout, global, [scanTimer]);
			scanTimer = null;
		}
		if (lazyObserver) {
			try {
				lazyObserver.disconnect();
			} catch {
				// Ignore observer disconnect errors so slot cleanup still runs.
			} finally {
				lazyObserver = null;
			}
		}
		pendingLazy.clear();
		for (const record of slots.values()) {
			try {
				collapseSlot(record);
			} catch {
				// Ignore per-slot collapse errors so remaining slots still clean up.
			}
		}
		slots.clear();
	};
	Reflect.apply(natives.addEventListener, global, [
		'pagehide',
		ownCallback(destroy),
		{ once: true },
	]);

	return {
		addSelectors(added: string[]) {
			if (destroyed) return;
			let changed = false;
			for (const s of added) {
				if (!selectors.has(s)) {
					selectors.add(s);
					changed = true;
				}
			}
			if (changed) {
				cachedChunks = null;
				// If a newly arrived generic cosmetic rule hid an outer wrapper around
				// an already-mounted host (e.g. ##.ad-wrap on NPR), promote the host
				// outside the hidden wrapper so the ad stays visible.
				for (const rec of slots.values()) {
					if (!rec.host || !connected(rec.origin)) continue;
					const anchor = visibleAnchor(rec.origin);
					if (
						anchor !== rec.origin &&
						parentOf(rec.host) !== parentOf(anchor)
					) {
						try {
							Reflect.apply(natives.insertAdjacentElement, anchor, [
								'afterend',
								rec.host,
							]);
						} catch {
							// ignore
						}
					}
				}
			}
			scheduleScan();
		},
		scan: scheduleScan,
		command(msg: AdReplaceCommand) {
			if (destroyed) {
				if (msg.type === 'ensureFrame' || msg.type === 'ensureShadowHost') {
					emit({
						type: 'ensureFrameResult',
						slotId: msg.slotId,
						key: msg.key,
						ok: false,
					});
				}
				return;
			}
			const record = slots.get(msg.slotId);
			if (!record) {
				if (msg.type === 'ensureFrame' || msg.type === 'ensureShadowHost') {
					emit({
						type: 'ensureFrameResult',
						slotId: msg.slotId,
						key: msg.key,
						ok: false,
					});
				}
				return;
			}
			if (msg.type === 'mount') mountSlot(record, msg.url, msg.options);
			else if (msg.type === 'ensureFrame' || msg.type === 'ensureShadowHost') {
				const targetEl =
					msg.type === 'ensureShadowHost'
						? mountShadowHost(record, {
								waitForReady: true,
								...msg.options,
							})
						: mountSlot(record, '', {
								waitForReady: true,
								...msg.options,
							});
				let delivered = false;
				if (targetEl) {
					let cur: Window = global as unknown as Window;
					const getParent = natives.windowParent;
					for (let depth = 0; depth < 12; depth++) {
						let next: Window | null;
						try {
							next = getParent
								? (Reflect.apply(getParent, cur, EMPTY) as Window | null)
								: cur.parent;
						} catch {
							break;
						}
						if (!next || next === cur) break;
						cur = next;
						try {
							const cb = (cur as unknown as Record<string, unknown>)[msg.key];
							if (typeof cb === 'function') {
								Reflect.apply(cb as (el: HTMLElement) => void, cur, [targetEl]);
								delivered = true;
								break;
							}
						} catch {
							// cross-origin parent; keep walking or stop
						}
					}
				}
				emit({
					type: 'ensureFrameResult',
					slotId: msg.slotId,
					key: msg.key,
					ok: delivered,
				});
			} else if (msg.type === 'reveal') revealHost(record);
			else if (msg.type === 'collapse') {
				collapseSlot(record);
				slots.delete(msg.slotId);
				rejected.add(record.origin);
				scanCount = 0;
				scheduleScan();
			}
		},
		destroy,
	};
}
