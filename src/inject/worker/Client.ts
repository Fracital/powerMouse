import { ParsedConfig } from '../../config';
import {
	governing,
	governsWorkerRequests,
	parsePolicies,
	type Policy,
	type WorkerPolicies,
} from '../../csp';
import { hostsApply } from '../../cspJudge';
import { sourcesMatch } from '../../cspSources';
import { workerKindPartition, workerKindUnisolated } from '../../partition';
import { routeXHR } from '../../routeURL';
import type { EmulateInfo } from '../../serviceWorkerTypes';
import StompURL from '../../StompURL';
import {
	CSP_WORKER,
	LOAD_HEADER,
	WORKER_PARTITION,
	WORKER_REPORT_LOAD,
} from '../../transport/messages';
import { privateChannel, replayOf } from '../../transport/ports';
import RemoteTransport from '../../transport/RemoteTransport';
import { bareClient } from '../bareClient';
import Client, { type HandedModules } from '../Client';
import ProxyModule from '../modules/Proxy';
import UnrouteModule from '../modules/Unroute';
import { LazySet, LazyWeakMap } from '../ownCollections';
import { dispatchAsTrusted } from '../violationDispatch';
import { trustTaggedViolations } from '../violationViews';
import ServiceWorkerGlobalModule from './modules/ServiceWorkerGlobal';

let transportPort: Promise<MessagePort> | undefined;
/** what this worker's transport port speaks to, made once: its sockets go over it, and the ports it hands its own workers are served by it */
let remote: RemoteTransport | undefined;

/** Called by the worker entry once it has started listening for TRANSPORT_INIT. */
export function setWorkerTransportPort(port: Promise<MessagePort>) {
	transportPort = port;
}

let workerModules: Promise<HandedModules | null> | undefined;

/**
 * Called by the entry of a dedicated worker: settles with the compiled wasm
 * modules the worker's first message brought, or that followed it (null
 * when the context that started it held none)
 */
export function setWorkerModules(modules: Promise<HandedModules | null>) {
	workerModules = modules;
}

let serviceWorkerPort: Promise<MessagePort> | undefined;

/** Called by the worker entry once it has started listening for SW_PORT (an emulated service worker's port to STomp's) */
export function setServiceWorkerPort(port: Promise<MessagePort>) {
	serviceWorkerPort = port;
}

/** the port an emulated service worker talks to STomp's service worker over */
export function getServiceWorkerPort(): Promise<MessagePort> | undefined {
	return serviceWorkerPort;
}

// taken when the bundle loads, before the page's code (or our own hooks)
// could replace them
const nativeAddEventListener = EventTarget.prototype.addEventListener;
const nativeRemoveEventListener = EventTarget.prototype.removeEventListener;
const nativeDispatchEvent = EventTarget.prototype.dispatchEvent;
const nativeSetTimeout = globalThis.setTimeout;
const NativeMessageEvent = globalThis.MessageEvent;
const NativeViolationEvent = globalThis.SecurityPolicyViolationEvent;
const nativeStringify = JSON.stringify;
/**
 * The origin this bundle was loaded from, as the frame of its own first
 * run names it (no page's script has run yet): a worker whose location is
 * opaque (a data: worker's) has the proxy's origin nowhere else
 */
const loadedFrom = (() => {
	try {
		return /(https?:\/\/[^/\s()]+)\/\S*:\d+:\d+/.exec(
			new Error().stack ?? '',
		)?.[1];
	} catch (error) {
		return undefined;
	}
})();

/** the events a held message or connect stands for */
const HELD_TYPES = ['message', 'connect'];

/**
 * Dispatch copies of events that were held from the worker's global (an
 * event that was stopped cannot be dispatched again): the same data, ports
 * and origin, in the order they came
 */
function dispatchHeld(events: readonly MessageEvent[]) {
	for (const event of events) {
		const replay = new NativeMessageEvent(event.type, {
			data: event.data,
			origin: event.origin,
			lastEventId: event.lastEventId,
			source: event.source,
			ports: [...event.ports],
		});
		// as the browser's as the event it stands for (src/transport/ports.ts)
		replayOf(event, replay);
		Reflect.apply(nativeDispatchEvent, globalThis, [replay]);
	}
}

// what the module preamble held, until it is dispatched
let preambleHeld: MessageEvent[] = [];
function releasePreambleHeld() {
	const events = preambleHeld;
	preambleHeld = [];
	dispatchHeld(events);
}

function firstPathSegmentAfter(path: string, start: number): string {
	const slash = path.indexOf('/', start);
	return slash === -1 ? path.slice(start) : path.slice(start, slash);
}

export default class WorkerClient extends Client {
	/** the version id when this worker is a page's emulated service worker (docs/service-workers.md) */
	serviceWorkerVersion?: string;
	/**
	 * The origin of this worker's routes where its location is opaque (a
	 * data: worker's): the one its bundle came from (Unroute proxyOrigin), so
	 * its routes read back and its bundle's frames are the inject's
	 */
	get bundleOrigin(): string | undefined {
		return this.global.location.origin === 'null' ? loadedFrom : undefined;
	}
	constructor(init: ParsedConfig, global: typeof globalThis) {
		super(init, global);
		this.isWorker = true;
		// the worker bundle carries the light rewriter library itself
		// (stomp:rewriter-lib, build.js), so even a worker whose policy
		// refuses code made from a string uses it: calling the bundled factory
		// evaluates nothing, and a rewrite the module declines is handed back
		// without a parser (src/rewriterLight.ts)
		// read before the worker's own script can change what it reads from
		void this.partition;
		// and whether its creator is isolated (src/partition.ts workerKind)
		try {
			const { pathname } = global.location;
			this.#routedUnisolated =
				pathname.startsWith(this.directory) &&
				workerKindUnisolated(
					firstPathSegmentAfter(pathname, this.directory.length),
				);
		} catch (error) {
			// no location to read
		}
		// a blob: worker's bootstrap names the policies it inherits
		const inherited = Reflect.getOwnPropertyDescriptor(global, CSP_WORKER);
		Reflect.deleteProperty(global, CSP_WORKER);
		if (inherited) this.judgeConnections(inherited.value);
		// the modules this worker is handed are its own workers' too; one it
		// starts before they are in waits for them with it
		if (this.wasmRewriter && workerModules) {
			this.expectModules();
			void workerModules.then(
				(modules) => this.holdModules(modules),
				() => this.holdModules(null),
			);
		}
	}
	#partition?: string;
	/**
	 * The partition of the context that started this worker: its route
	 * names it (a blob: worker's bootstrap sets it), so it is known before
	 * the worker's own script runs. An emulated service worker takes its
	 * registration's.
	 */
	override get partition(): string {
		if (this.#partition !== undefined) return this.#partition;
		let partition = '';
		const named = (this.global as Record<string, unknown>)[WORKER_PARTITION];
		if (typeof named === 'string') {
			partition = named;
			Reflect.deleteProperty(this.global, WORKER_PARTITION);
		} else
			try {
				const { pathname } = this.global.location;
				if (pathname.startsWith(this.directory))
					partition = workerKindPartition(
						firstPathSegmentAfter(pathname, this.directory.length),
						this.codec,
					);
			} catch (error) {
				// no location to read: first-party
			}
		this.#partition = partition;
		return partition;
	}
	/** an emulated service worker's partition is its registration's */
	set partition(partition: string) {
		this.#partition = partition;
	}
	/**
	 * The policies this worker judges its own requests by (src/csp.ts
	 * WorkerPolicies), each with what 'self' means in it, and how a report
	 * names the worker's URL; null for none
	 */
	#policies: {
		policies: { policy: Policy; self: URL }[];
		named?: 'blob' | 'data';
	} | null = null;
	/** a blob: worker's: the page's script its bootstrap imports (WorkerPolicies.script) */
	#bootstrapped: string | null = null;
	/** the views of the violations judgeConnections dispatched, which the worker's listeners read as trusted (violationDispatch) */
	readonly #violations = new LazyWeakMap<object, object>();
	#viewsOn = false;
	/**
	 * Hands the worker the policies its requests are judged by: its
	 * script's response's (the route's preamble, an emulated service
	 * worker's), or its creator's (a blob: worker's bootstrap, a data:
	 * worker's route). The browser applies none of them to the proxy's
	 * URLs, and no service worker sees a WebSocket or a session (the service
	 * worker judges the worker's other requests by them too). The first a
	 * worker is handed are its own: a script it imports after hands none.
	 */
	judgeConnections(given: unknown) {
		if (this.#policies !== null) return;
		const { policies, named, script, browser } = (given ??
			{}) as Partial<WorkerPolicies>;
		if (!Array.isArray(policies)) return;
		if (typeof script === 'string') this.#bootstrapped = script;
		if (Array.isArray(browser)) this.#hideBrowserViolations(browser);
		const parsed: { policy: Policy; self: URL }[] = [];
		for (const entry of policies) {
			if (!Array.isArray(entry)) continue;
			const [text, disposition, self] = entry;
			if (
				typeof text !== 'string' ||
				(disposition !== 'enforce' && disposition !== 'report') ||
				typeof self !== 'string'
			)
				continue;
			let url: URL;
			try {
				url = new URL(self);
			} catch (error) {
				continue;
			}
			for (const policy of parsePolicies(text, disposition, 'header'))
				if (governsWorkerRequests(policy)) parsed.push({ policy, self: url });
		}
		const policiesObj: {
			policies: typeof parsed;
			named?: 'blob' | 'data';
		} = { policies: parsed };
		if (named === 'blob' || named === 'data') policiesObj.named = named;
		this.#policies = policiesObj;
		this.#trustViolations();
	}
	/** the browser policies this worker's realm inherited (WorkerPolicies.browser) */
	#browser: string[] = [];
	/**
	 * The violations of the browser policies a blob: worker's realm inherits
	 * from its document never reach the page: the worker reports its
	 * requests by the page's policies (requestVerdict), and the browser's
	 * name the proxy (a local scheme's request, a data: fetch a report-only
	 * policy lets out, is reported by both). A listener of the inject's,
	 * before any of the page's, stops them.
	 */
	#hideBrowserViolations(browser: unknown[]) {
		const len = browser.length;
		let texts: string[] | null = null;
		for (let i = 0; i < len; i++) {
			const item = browser[i];
			if (typeof item !== 'string' || item === '') {
				texts = browser.slice(0, i) as string[];
				for (let j = i + 1; j < len; j++) {
					const next = browser[j];
					if (typeof next === 'string' && next !== '') texts.push(next);
				}
				break;
			}
		}
		if (texts === null) texts = browser as string[];
		if (!texts.length) return;
		this.#browser = texts;
		const hidden = new Set(texts);
		// (read with the realm's own, before the page's script can change them)
		const stop = Reflect.get(
			Event.prototype,
			'stopImmediatePropagation',
		) as Event['stopImmediatePropagation'];
		// (Firefox's workers have no SecurityPolicyViolationEvent: none of
		// their violations is an event, and there is nothing to hide)
		if (typeof NativeViolationEvent !== 'function') return;
		const originalPolicy = Reflect.getOwnPropertyDescriptor(
			NativeViolationEvent.prototype,
			'originalPolicy',
		)?.get;
		if (!originalPolicy) return;
		Reflect.apply(EventTarget.prototype.addEventListener, globalThis, [
			'securitypolicyviolation',
			(event: SecurityPolicyViolationEvent) => {
				if (hidden.has(Reflect.apply(originalPolicy, event, [])))
					Reflect.apply(stop, event, []);
			},
			true,
		]);
	}
	/** what a blob: worker this worker makes inherits of its policies (src/csp.ts WorkerPolicies), or null for none */
	connectInheritance(): WorkerPolicies | null {
		const policies = this.#policies?.policies ?? [];
		if (!policies.length) return null;
		const len = policies.length;
		const mapped: WorkerPolicies['policies'] = new Array(len);
		for (let i = 0; i < len; i++) {
			const entry = policies[i];
			mapped[i] = [
				entry.policy.text,
				entry.policy.disposition,
				entry.self.href,
			];
		}
		const out: WorkerPolicies = {
			policies: mapped,
			named: 'blob',
		};
		if (this.#browser.length) out.browser = this.#browser;
		return out;
	}
	override apply(deferPost = false) {
		super.apply(deferPost);
		this.#trustViolations();
		if (this.#routedUnisolated) this.notIsolated();
	}
	/** this worker's route says its creator is not cross-origin isolated */
	#routedUnisolated = false;
	#unisolated = false;
	/**
	 * The context that started this dedicated worker is not cross-origin
	 * isolated natively, though the host's page is, or the proxy isolates
	 * the context's cluster with a Document-Isolation-Policy (its route says
	 * so, or a blob: or data: worker's bootstrap calls this before the
	 * worker's own script): natively it is not either. Chrome already makes
	 * it so under an isolated host (its creator's served Permissions-Policy
	 * reaches it); WebKit and Firefox isolate every worker of an isolated
	 * page, and a Document-Isolation-Policy every worker of its documents, so
	 * here its `crossOriginIsolated` reads false and its SharedArrayBuffer
	 * global is gone, and a worker it starts is told the same
	 * (src/inject/workerStart.ts). Only a context the proxy isolates says it.
	 */
	notIsolated() {
		this.isolation = 'n';
	}
	override hideSharedArrayBuffer() {
		if (!this.isolation?.includes('n') || this.#unisolated) return;
		this.#unisolated = true;
		Reflect.deleteProperty(this.global, 'SharedArrayBuffer');
		const proxyModule = this.getModule(ProxyModule)!;
		for (
			let owner: object | null = this.global;
			owner;
			owner = Reflect.getPrototypeOf(owner)
		) {
			const descriptor = Reflect.getOwnPropertyDescriptor(
				owner,
				'crossOriginIsolated',
			);
			if (!descriptor) continue;
			if (descriptor.get)
				Reflect.defineProperty(owner, 'crossOriginIsolated', {
					...descriptor,
					get: proxyModule.wrapFunction(
						descriptor.get,
						(target, that, args) => {
							Reflect.apply(target, that, args);
							return false;
						},
					),
				});
			break;
		}
	}
	/** its listeners read its own violations as trusted, once there is a policy to report them (violationViews) */
	#trustViolations() {
		if (this.#viewsOn || !this.applied || !this.#policies?.policies.length)
			return;
		this.#viewsOn = true;
		trustTaggedViolations(
			this.global,
			this.getModule(ProxyModule)!,
			this.#violations,
		);
	}
	/**
	 * Judges a connection of this worker's to `url` (a WebSocket, a
	 * WebTransport session) by its policies' connect-src (requestVerdict).
	 * True where an enforced one refuses it.
	 */
	connectVerdict(url: URL): boolean {
		return this.requestVerdict('connect-src', url);
	}
	/**
	 * Judges a request of this worker's for `url` by its policies'
	 * `directive` (connect-src: a fetch, an XMLHttpRequest, an EventSource,
	 * a socket, a session; script-src-elem: importScripts, import();
	 * worker-src: a worker), as Chrome does (measured, Chrome 157): each
	 * policy that refuses it reports it on the worker's global a task later
	 * (trusted; the worker's URL as its documentURI, the page's code that
	 * made it as its place, its script's URL without the query as its
	 * sourceFile, `blob` or `data` for those, none where `sourced` is false
	 * (an EventSource's), status 0; a local scheme's URL as its scheme), and
	 * to the policy's report-uri (#deliverReport). A refused request is never
	 * made, and the browser judges a request it lets out once more: a
	 * report-only policy alone reports it `reportTimes` times. True where an
	 * enforced one refuses it.
	 */
	requestVerdict(
		directive: string,
		url: URL,
		reportTimes = 1,
		sourced = true,
	): boolean {
		const judged = this.#policies;
		if (!judged?.policies.length) return false;
		// (the bootstrap's import of a blob: worker's own script is not one)
		if (directive === 'script-src-elem' && url.href === this.#bootstrapped)
			return false;
		const list = judged.policies;
		let refusing: typeof list | null = null;
		let refused = false;
		for (let i = 0; i < list.length; i++) {
			const entry = list[i];
			const governed = governing(entry.policy, directive);
			if (
				governed !== null &&
				// a script list that decides by more than the URL is left to
				// the browser, which judges no worker's (as the service worker,
				// src/server/contentPolicies.ts refusingPolicies)
				(directive !== 'script-src-elem' || hostsApply(governed.sources)) &&
				!sourcesMatch(governed.sources, url, entry.self)
			) {
				if (refusing === null) refusing = [entry];
				else refusing.push(entry);
				if (entry.policy.disposition === 'enforce') refused = true;
			}
		}
		if (!refusing) return false;
		if (typeof NativeViolationEvent !== 'function') return refused;
		const stripHash = (href: string) => {
			const at = href.indexOf('#');
			return at === -1 ? href : href.slice(0, at);
		};
		const own = judged.named ?? stripHash(this.url.url.href);
		// (the page's frame that made the request: the hook is under it)
		const site = sourced
			? this.getModule(UnrouteModule)?.callerSite()
			: undefined;
		const sourceFile = sourced
			? (judged.named ??
				(() => {
					const raw = site?.filename || own;
					const q = raw.indexOf('?');
					const h = raw.indexOf('#');
					if (q === -1) return h === -1 ? raw : raw.slice(0, h);
					return raw.slice(0, h === -1 || q < h ? q : h);
				})())
			: '';
		const lineNumber = site?.filename ? site.lineno : 0;
		// (an import() is the one script-src-elem request reported once: the
		// rewrite wraps the whole call, so in a script the service worker
		// rewrote (a file, a blob:), whose map places the wrap at `import`,
		// the frame is there, where natively the place is its specifier's,
		// `import(` on)
		const columnNumber = site?.filename
			? site.colno +
				(directive === 'script-src-elem' &&
				reportTimes === 1 &&
				judged.named !== 'data'
					? 7
					: 0)
			: 0;
		const proto = url.protocol;
		let blockedURI: string;
		switch (proto) {
			case 'https:':
			case 'http:':
			case 'wss:':
			case 'ws:':
				blockedURI = stripHash(url.href);
				break;
			case 'data:':
				blockedURI = 'data';
				break;
			case 'blob:':
				blockedURI = 'blob';
				break;
			default:
				blockedURI = proto.slice(0, -1);
		}
		for (const { policy, self } of refusing) {
			const body: Record<string, unknown> = {
				'document-uri': own,
				referrer: '',
				'violated-directive': directive,
				'effective-directive': directive,
				'original-policy': policy.text,
				disposition: policy.disposition,
				'blocked-uri': blockedURI,
				'status-code': 0,
				'script-sample': '',
			};
			if (sourceFile) {
				body['line-number'] = lineNumber;
				body['column-number'] = columnNumber;
				body['source-file'] = sourceFile;
			}
			this.#deliverReport(policy, self, body);
			for (let i = refused ? 1 : reportTimes; i > 0; i--)
				Reflect.apply(nativeSetTimeout, globalThis, [
					() => {
						const event = new NativeViolationEvent('securitypolicyviolation', {
							bubbles: true,
							composed: true,
							blockedURI,
							documentURI: own,
							referrer: '',
							violatedDirective: directive,
							effectiveDirective: directive,
							originalPolicy: policy.text,
							disposition: policy.disposition,
							sourceFile,
							statusCode: 0,
							lineNumber,
							columnNumber,
							sample: '',
						});
						dispatchAsTrusted(
							this.global,
							this.getModule(ProxyModule)!,
							this.#violations,
							nativeDispatchEvent,
							globalThis,
							[globalThis],
							event,
						);
					},
				]);
		}
		return refused;
	}
	/** the reports this worker sent, as their bodies read */
	readonly #sentReports = new LazySet<string>();
	/**
	 * Send the report of a violation of `policy` (Chrome's members, in its
	 * order) to the policy's report-uri endpoints (resolved against `self`,
	 * the URL the policy's 'self' is), as Chrome does for a
	 * worker (measured, Chrome 157): one POST of application/csp-report to
	 * each as the violation is made, no-cors with Sec-Fetch-Dest: report, the
	 * worker's URL as its Referer, none again for a report that reads as one
	 * the worker sent. The browser never gets the worker's policy, so the
	 * service worker sends it, for a request that names WORKER_REPORT_LOAD
	 * and whose endpoint and body it finds in the worker's own policies
	 */
	#deliverReport(policy: Policy, self: URL, report: Record<string, unknown>) {
		const endpoints = policy.directives.get('report-uri');
		if (!endpoints?.length) return;
		const text = nativeStringify({ 'csp-report': report });
		if (this.#sentReports.has(text)) return;
		this.#sentReports.add(text);
		for (const endpoint of endpoints) {
			let url: URL;
			try {
				url = new URL(endpoint, self);
			} catch (error) {
				continue;
			}
			if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
			try {
				this.nativeFetch(routeXHR(new StompURL(url, this.url)), {
					method: 'POST',
					body: text,
					credentials: 'same-origin',
					keepalive: true,
					headers: {
						'content-type': 'application/csp-report',
						[LOAD_HEADER]: WORKER_REPORT_LOAD,
					},
				}).catch(() => {});
			} catch (error) {
				// a worker being closed
			}
		}
	}
	/** the `sw:` route's preamble: this worker is a page's service worker */
	emulateServiceWorker(info: EmulateInfo) {
		this.serviceWorkerVersion = info.version.id;
		this.partition = info.partition ?? '';
		this.getModule(ServiceWorkerGlobalModule)!.emulate(info);
	}
	/** the `sw:` route's postamble: the script's top level ran to its end */
	serviceWorkerEvaluated() {
		this.getModule(ServiceWorkerGlobalModule)!.evaluated();
	}
	protected override makeBare(port: MessagePort | Promise<MessagePort>) {
		return bareClient((remote ??= new RemoteTransport(port)));
	}
	/**
	 * A port for a worker this worker starts: its own transport serves
	 * another (a worker has no service worker container to ask, Chrome 157)
	 */
	override requestTransportPort(): MessagePort {
		const [mine, theirs] = privateChannel();
		(remote ??= new RemoteTransport(this.ownTransportPort())).serve(theirs);
		return mine;
	}
	protected override ownTransportPort(): MessagePort | Promise<MessagePort> {
		if (!transportPort)
			throw new Error('Stomp: this worker was not handed a transport port');

		return transportPort;
	}
	/**
	 * Dispatch again, after the current task, the messages (a shared worker's
	 * connects) the module preamble held while it loaded this bundle: they
	 * came during its top-level await, when the page's module had not set
	 * its handlers yet, and natively its top level runs before any message
	 */
	releaseHeld(events: readonly MessageEvent[] | undefined) {
		if (!events?.length) return;
		for (let i = 0; i < events.length; i++) preambleHeld.push(events[i]);
		Reflect.apply(nativeSetTimeout, globalThis, [releasePreambleHeld]);
	}
	/**
	 * Hold the messages and connects that arrive until `until` settles, then
	 * dispatch them again: a blob: module worker's bootstrap imports the
	 * page's module only once the client is in place, and the page's handlers
	 * exist only once that import has run. The transport's own message is
	 * taken by the entry's listener, which comes first.
	 */
	async holdEvents(until: Promise<unknown>): Promise<unknown> {
		const held: MessageEvent[] = [];
		const hold = (event: Event) => {
			event.stopImmediatePropagation();
			held.push(event as MessageEvent);
		};
		for (const type of HELD_TYPES)
			Reflect.apply(nativeAddEventListener, globalThis, [type, hold]);
		try {
			return await until;
		} finally {
			for (const type of HELD_TYPES)
				Reflect.apply(nativeRemoveEventListener, globalThis, [type, hold]);
			// the preamble's, when they are still waiting, came first
			releasePreambleHeld();
			dispatchHeld(held);
		}
	}
}
