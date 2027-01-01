import type { OpenerFacts } from '../coop';
import type { HopPolicy } from '../csp';

// What documents told the worker about the navigations they started
// (NAVIGATION_HINT): the initiator's origin, as the worker verified it, and
// whether the page had user activation. Keyed by the destination's real URL
// without its fragment, taken by the navigation that names it, kept a few seconds.
const KEPT = 256;
const TTL_MS = 5000;

export interface NavigationHint {
	origin: string;
	activated: boolean;
	/** a frame's: its element's allow attribute */
	allow?: string;
	/** the address of the controller the document that sent it is routed under */
	directory: string;
	/** the nested route marker of that document's frame, false at the top level */
	nested: string | false;
	/** whether that document is the routed one itself: its address is then the navigation's referrer */
	own: boolean;
	/** the client that sent it (declarativeNetRequest's frame tree and tab ids) */
	client?: string;
	/** the navigation may be another window's than that client's (a popup, a target) */
	opens?: boolean;
	/** that client set a frame's src: it is the frame's parent */
	framing?: boolean;
}

const hints = new Map<string, NavigationHint & { at: number }>();
const waiters = new Map<string, Set<() => void>>();

const keyOf = (url: string) => {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
};

function setCapped<V>(map: Map<string, V>, key: string, value: V): void {
	map.delete(key);
	if (map.size >= KEPT) {
		let drop = Math.max(1, KEPT >> 3);
		for (const oldest of map.keys()) {
			map.delete(oldest);
			if (--drop === 0) break;
		}
	}
	map.set(key, value);
}

function wakeWaiters(key: string): void {
	const waiting = waiters.get(key);
	if (!waiting) return;
	waiters.delete(key);
	for (const wake of waiting) wake();
}

export function recordNavigationHint(url: string, hint: NavigationHint) {
	const key = keyOf(url);
	setCapped(hints, key, { ...hint, at: performance.now() });
	wakeWaiters(key);
}

function peekByKey(key: string): NavigationHint | null {
	if (!hints.size) return null;
	const hint = hints.get(key);
	if (!hint) return null;
	if (performance.now() - hint.at > TTL_MS) {
		hints.delete(key);
		return null;
	}
	return hint;
}

/** the hint for a navigation to `url`, left for the navigation that takes it */
export function peekNavigationHint(url: string): NavigationHint | null {
	if (!hints.size) return null;
	return peekByKey(keyOf(url));
}

function waitFor(key: string, ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		let existing = waiters.get(key);
		if (!existing) {
			existing = new Set();
			waiters.set(key, existing);
		}
		const set = existing;
		let settled = false;
		const wake = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			set.delete(wake);
			if (!set.size && waiters.get(key) === set) waiters.delete(key);
			resolve();
		};
		const timer = setTimeout(wake, ms);
		set.add(wake);
	});
}

/** peekNavigationHint, waiting up to `ms` for the hint to arrive */
export async function awaitNavigationHintPeek(
	url: string,
	ms: number,
): Promise<NavigationHint | null> {
	const key = keyOf(url);
	const hint = peekByKey(key);
	if (hint) return hint;
	if (!(ms > 0)) return null;
	await waitFor(key, ms);
	return peekByKey(key);
}

/**
 * The navigations a host started itself (a typed address, RemoteFrame.go),
 * by URL, when it told the worker: no document's hint is coming for them,
 * and the navigation waits for none (the isolated host's frame sends no
 * referrer, and each one it navigated waited the whole wait: 100 ms of
 * every address typed). Taken by the navigation that names it.
 */
const hostStarted = new Map<string, number>();

/** the host is about to navigate a frame of its own to `url` */
export function noteHostNavigation(url: string) {
	const key = keyOf(url);
	setCapped(hostStarted, key, performance.now());
	wakeWaiters(key);
}

/** whether the host told of a navigation to `key` (taken) */
function hostTook(key: string): boolean {
	if (!hostStarted.size) return false;
	const at = hostStarted.get(key);
	if (at === undefined) return false;
	hostStarted.delete(key);
	return performance.now() - at <= TTL_MS;
}

function takeByKey(key: string): NavigationHint | null {
	if (!hints.size) return null;
	const hint = hints.get(key);
	if (!hint) return null;
	hints.delete(key);
	return performance.now() - hint.at > TTL_MS ? null : hint;
}

/** the hint for a navigation to `url`, taken (it serves one navigation), when one arrived */
export function takeNavigationHint(url: string): NavigationHint | null {
	if (!hints.size) return null;
	return takeByKey(keyOf(url));
}

/** the hint for `url`, waiting up to `ms` for it to arrive (its message may trail the navigation) */
export async function awaitNavigationHint(
	url: string,
	ms: number,
): Promise<NavigationHint | null> {
	const key = keyOf(url);
	const hint = takeByKey(key);
	if (hint) return hint;
	if (hostTook(key)) return null;
	if (!(ms > 0)) return null;
	await waitFor(key, ms);
	const told = takeByKey(key);
	hostTook(key);
	return told;
}

/**
 * What the documents a navigation concerns told the worker of the page's
 * policies that judge its later hops and the document it ends in
 * (NavigationHintMessage `csp`): kept by the real URL the navigation began
 * at, for as long as a redirect chain may take, and never taken (every hop
 * asks). A form's form-action and its frame's parent's frame-src are told
 * of one navigation by two documents, and kept side by side.
 */
export interface NavigationChain {
	policies: {
		policy: HopPolicy;
		/** the client that told it, which is told of a report-only refusal */
		client?: string;
		/** the policy is the parent's of the frame that told it */
		parent: boolean;
	}[];
	/** a frame's: its real ancestors' origins, nearest first */
	ancestors?: string[];
	/**
	 * a frame's: the policy its element's csp attribute requires of the
	 * document it ends in (CSP Embedded Enforcement), when it has one
	 */
	required?: string;
	/** a top-level navigation's opener policy facts (src/coop.ts) */
	coop?: OpenerFacts;
}

const chains = new Map<string, NavigationChain & { at: number }>();
const CHAIN_TTL_MS = 60_000;

export function recordNavigationChain(
	url: string,
	policies: HopPolicy[],
	ancestors: string[] | undefined,
	client: string | undefined,
	parent: boolean,
	required?: string,
	coop?: OpenerFacts,
) {
	const key = keyOf(url);
	const raw = chains.get(key);
	const now = performance.now();
	const known = raw && now - raw.at <= CHAIN_TTL_MS ? raw : null;
	let merged: NavigationChain['policies'];
	if (!policies.length) {
		merged = known?.policies ?? [];
	} else if (!known?.policies.length) {
		merged = new Array(policies.length);
		for (let i = 0; i < policies.length; i++) {
			merged[i] = { policy: policies[i], client, parent };
		}
	} else {
		const directives = new Set<string>();
		for (let i = 0; i < policies.length; i++) {
			directives.add(policies[i][0]);
		}
		merged = [];
		const existing = known.policies;
		for (let i = 0; i < existing.length; i++) {
			const entry = existing[i];
			if (!directives.has(entry.policy[0])) merged.push(entry);
		}
		for (let i = 0; i < policies.length; i++) {
			merged.push({ policy: policies[i], client, parent });
		}
	}
	setCapped(chains, key, {
		policies: merged,
		ancestors: ancestors ?? known?.ancestors,
		// (told with the ancestors: a frame's hint says it, or that it has none)
		required: ancestors ? required : known?.required,
		coop: coop ?? known?.coop,
		at: now,
	});
}

/** what the documents of a navigation that began at `url` told of it, if they did lately */
export function navigationChain(url: string): NavigationChain | null {
	if (!chains.size) return null;
	const key = keyOf(url);
	const chain = chains.get(key);
	if (!chain) return null;
	if (performance.now() - chain.at > CHAIN_TTL_MS) {
		chains.delete(key);
		return null;
	}
	return chain;
}

/**
 * A navigation of another window that a document started (INITIATOR_ROUTE):
 * the inject makes it from that window's realm, since the browser would not
 * let the frame navigate an ancestor inside the host's frame, so the
 * request names that window as its referrer. The document that started it
 * is the navigation's initiator, as natively: its routed URL is the
 * referrer under its own policy (the announcement's, which the browser
 * filled in from the document), its origin judges Sec-Fetch-Site, and its
 * activation Sec-Fetch-User. Keyed and kept as the hints are, and it wins
 * over the hint the navigated window's own navigate event sends.
 */
export interface NavigationInitiator {
	/** the initiator's routed URL, '' for an opaque one (no referrer) */
	referrer: string;
	policy: ReferrerPolicy;
	/** its real origin, "null" for an opaque one */
	origin: string;
	activated: boolean;
}

const initiators = new Map<string, NavigationInitiator & { at: number }>();

export function recordNavigationInitiator(
	url: string,
	initiator: NavigationInitiator,
) {
	const key = keyOf(url);
	setCapped(initiators, key, { ...initiator, at: performance.now() });
}

/** the initiator a document announced for a navigation to `url`, taken */
export function takeNavigationInitiator(
	url: string,
): NavigationInitiator | null {
	if (!initiators.size) return null;
	const key = keyOf(url);
	const initiator = initiators.get(key);
	if (!initiator) return null;
	initiators.delete(key);
	return performance.now() - initiator.at > TTL_MS ? null : initiator;
}
