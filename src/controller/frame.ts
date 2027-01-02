// Runs inside dist/controllerFrame.html on the proxy origin. Owns the
// service worker registration, the transport and a StompController; the
// host application (a different origin) drives it over postMessage through
// RemoteController. Proxied frames are same-origin siblings of this frame, so
// it can read their location and drive their history on the host's behalf.
import type { ProxyTransport } from '@mercuryworkshop/proxy-transports';
import type {
	ExtensionPromptAnswer,
	ExtensionPromptRequest,
	ExtensionsChange,
} from '../extensions/types';
import { helperNames } from '../helperNames';
import type { HookErrorInfo } from '../hooks';
import type { PasskeyAnswer, PasskeyPrompt } from '../passkeys/types';
import { checkProfile } from '../profile';
import { constructTransport, resolveHttp3 } from '../transport/construct';
import type {
	IdentityChooserRequest,
	RequestInfo,
} from '../transport/messages';
import { RpcHelper } from '../transport/rpc';
import type { TransportNote } from '../transport/transportLog';
import type { CarrierInfo } from '../transport/wispWebTransport';
import { fastCanonicalOrigin } from '../urlShape';
import { isApartAgent, outOfReach, runApartAgent } from './apart';
import { schemeOf } from './colorScheme';
import type { HubTabs } from './extensions';
import { shareGeometry } from './geometry';
import {
	answerRun,
	bindHistory,
	canTraverse,
	clientView,
	earlierWindows,
	noteActivation,
	noteBrowserNavigation,
	reloadWindow,
	stopWindow,
	traverse,
} from './history';
import { StompController, type PermissionRequest } from './index';
import {
	ControllerFrameInit,
	FRAME_HELLO,
	FRAME_REFUSED,
	FrameBound,
	FrameRefusal,
	HostBound,
	REMOTE_RPC,
	StaleInfo,
	STORAGE_BLOCKED,
	TransportDescriptor,
} from './messages';
import { forgetProfile, serviceWorkerScript } from './profiles';

const ignore = () => {};
const EMPTY_TRANSFER: Transferable[] = [];

/** the host's frames as the extensions' tabs, asked over the frame's RPC */
function hostTabs(
	ask: (op: string, args: unknown[]) => Promise<unknown>,
): HubTabs {
	const call =
		<T>(op: string) =>
		(...args: unknown[]) =>
			ask(op, args) as Promise<T>;
	return {
		list: call('list'),
		ofClient: call('ofClient'),
		localFrame: call('localFrame'),
		create: call('create'),
		navigate: call('navigate'),
		reload: call('reload'),
		back: call('back'),
		forward: call('forward'),
		close: call('close'),
		activate: call('activate'),
	};
}

/** the origins the frame's meta lists; none: it trusts whichever page embeds it */
function listedOrigins(): string[] {
	const meta = document.querySelector<HTMLMetaElement>(
		'meta[name="stomp-allowed-origins"]',
	);
	const content = meta?.content;
	if (!content) return [];
	const parts = content.split(/\s+/);
	for (let i = 0; i < parts.length; i++) {
		if (!parts[i]) return parts.filter(Boolean);
	}
	return parts;
}

/**
 * The embedding page's origin as this document can read it at load: the
 * parent's own (`location.ancestorOrigins`, which a referrer policy does not
 * hide in Chrome), else, in a browser without it, the referrer's. Null when
 * neither says (a host page whose Referrer-Policy is `no-referrer` or
 * `same-origin`): the page is asked (FRAME_HELLO), and the browser's origin
 * of its answer is the embedder's.
 */
function embedderOrigin(): string | null {
	const ancestors = location.ancestorOrigins;
	if (ancestors) {
		// 'null': an opaque parent, or one a referrer policy hides; its
		// answer to the hello says which
		const parent = ancestors[0];
		return parent && parent !== 'null' ? parent : null;
	}
	const ref = document.referrer;
	if (!ref || ref.indexOf(':') === -1) return null;
	try {
		const origin = fastCanonicalOrigin(ref) ?? new URL(ref).origin;
		return origin === 'null' ? null : origin;
	} catch (error) {
		return null;
	}
}

const listed = new Set(listedOrigins());

/** whether the frame serves a page of `origin`: one the meta lists, any page when it lists none, never an opaque one */
const allowed = (origin: string) =>
	origin !== 'null' && (!listed.size || listed.has(origin));

/** refuse the embedding page: this frame says so, and so does the page's `wait()` */
function refuse(origin: string) {
	document.body.textContent = 'Embedding origin is not allowed.';
	const refusal: FrameRefusal = {
		reason: origin === 'null' ? 'opaque' : 'listed',
		origin,
	};
	window.parent.postMessage({ [FRAME_REFUSED]: refusal }, '*');
}

// the agent of the documents a Document-Isolation-Policy isolates, which
// runs this script too (./apart.ts)
if (isApartAgent()) runApartAgent();
else if (window === window.parent) {
	document.body.textContent =
		'This page is the Stomp controller frame; it only works embedded by a host application.';
} else {
	// the embedder's origin once it is known and allowed; until then the
	// frame says nothing to the page and hears nothing from it
	let hostOrigin = '';
	const atLoad = embedderOrigin();

	if (atLoad !== null && !allowed(atLoad)) {
		refuse(atLoad);
	} else {
		let controller: StompController | undefined;

		async function activated(registration: ServiceWorkerRegistration) {
			const worker =
				registration.active || registration.waiting || registration.installing;
			if (!worker) throw new Error('No service worker in registration');
			if (worker.state === 'activated') return worker;
			if (worker.state === 'redundant')
				throw new Error('Service worker became redundant');
			return new Promise<ServiceWorker>((resolve, reject) => {
				const onStateChange = () => {
					if (worker.state === 'activated') {
						worker.removeEventListener('statechange', onStateChange);
						resolve(worker);
					} else if (worker.state === 'redundant') {
						worker.removeEventListener('statechange', onStateChange);
						reject(new Error('Service worker became redundant'));
					}
				};
				worker.addEventListener('statechange', onStateChange);
			});
		}

		/** the descriptor with its module URL resolved, refused off the proxy origin */
		function onProxyOrigin(
			descriptor: TransportDescriptor,
		): TransportDescriptor {
			const url = new URL(descriptor.module, location.href);
			if (url.origin !== location.origin)
				throw new Error('Transport modules must live on the proxy origin');
			const resolved = resolveHttp3(
				{ ...descriptor, module: url.href },
				location.href,
			);
			const http3 = resolved.http3;
			if (
				http3 &&
				http3 !== true &&
				http3.module &&
				(fastCanonicalOrigin(http3.module) ?? new URL(http3.module).origin) !==
					location.origin
			)
				throw new Error('The HTTP/3 module must live on the proxy origin');
			return resolved;
		}

		function loadTransport(
			descriptor: TransportDescriptor,
		): Promise<ProxyTransport> {
			return constructTransport(onProxyOrigin(descriptor));
		}

		/**
		 * A proxied frame is a same-origin sibling of this frame. The host
		 * addresses it by index into its `frames` list (indexed access on a
		 * cross-origin parent is allowed; named access is not).
		 */
		// the client's name on a proxied window: the controller's config's, once
		// the controller exists (the defaults until then)
		const clientName = () => helperNames(controller?.config).client;
		/** a proxied frame's window, its history told how to read its documents */
		function historyWindow(index: number) {
			const win = proxiedWindow(index);
			if (win)
				bindHistory(
					win,
					(target) => clientView(target, clientName()),
					earlierWindows(win, clientName()),
				);
			return win;
		}
		function proxiedWindow(index: number): (Window & typeof globalThis) | null {
			if (!Number.isInteger(index) || index < 0) return null;
			try {
				const win = window.parent[index] as
					(Window & typeof globalThis) | undefined;
				if (!win || win === window) return null;
				// same-origin with us, and one of ours (it has the client), or
				// still blank before its first navigation
				if (
					clientName() in (win as object) ||
					win.location.href === 'about:blank'
				)
					return win;
				return null;
			} catch (error) {
				return null; // cross-origin: not a proxied frame
			}
		}

		/**
		 * whether the host's frame at `index` may show a document of this
		 * origin out of this realm's reach (./apart.ts): a frame of the host
		 * the host asks about (one of its proxied frames) that refuses this
		 * realm
		 */
		function apartFrame(index: number): boolean {
			if (!controller || !Number.isInteger(index) || index < 0) return false;
			try {
				const win = window.parent[index] as Window | undefined;
				return !!win && win !== window && outOfReach(win);
			} catch (error) {
				return false;
			}
		}
		/** a frame the host addresses: its index, and the slot of the site pool its document reported from */
		function framed(asked: number | { index: number; origin?: string }) {
			return typeof asked === 'number'
				? { index: asked, origin: undefined }
				: {
						index: Number(asked?.index),
						origin:
							typeof asked?.origin === 'string' ? asked.origin : undefined,
					};
		}

		const rpc: RpcHelper<FrameBound, HostBound> = new RpcHelper<
			FrameBound,
			HostBound
		>(
			{
				init: async (init: ControllerFrameInit) => {
					let registration: ServiceWorkerRegistration;
					try {
						const profile = checkProfile(init.profile);
						// a profile that starts empty (Tor mode's first tab) is
						// forgotten before its worker is registered
						if (profile && init.freshProfile) await forgetProfile(profile);
						registration = await navigator.serviceWorker.register(
							serviceWorkerScript(
								new URL(init.directory, location.href),
								init.assets,
								profile,
							),
							{ scope: init.directory, updateViaCache: 'none' },
						);
					} catch (error) {
						// a frame of another site than the top page gets no service
						// worker (and no other storage) where the browser blocks
						// third-party cookies; Chrome says only "The user denied
						// permission to use Service Worker"
						const access = await document
							.hasStorageAccess?.()
							.catch(() => true);
						if (access !== false) throw error;
						throw new Error(
							`${STORAGE_BLOCKED}: the browser blocks storage for ${location.origin} inside ${hostOrigin} (third-party cookies are blocked), so the proxy cannot register its service worker. Allow third-party cookies for ${new URL(hostOrigin).host}, or serve the host page and the proxy from one site.`,
							{ cause: error },
						);
					}
					// the controller waits for the worker to activate before its
					// first handshake, and is made now: the transport (its worker,
					// its module, the wisp carrier) starts while the service worker
					// installs, which on a first visit took longer than all of it
					const activating = activated(registration);
					activating.catch(ignore);
					// the site pool: the slots' origins, which frame one another's
					// documents (a frame of another site in a page), as the proxy
					// origin's and the host's do
					const slots: string[] = [];
					const rawOrigins = init.sitePool ? init.sitePool.origins : [];
					for (let i = 0; i < rawOrigins.length; i++) {
						const raw = rawOrigins[i];
						if (!raw || raw.indexOf(':') === -1) continue;
						const fast = fastCanonicalOrigin(raw);
						if (fast !== null) {
							if (fast !== location.origin) slots.push(fast);
						} else {
							try {
								const origin = new URL(raw).origin;
								if (origin && origin !== location.origin) slots.push(origin);
							} catch (error) {
								// skip invalid pool origin
							}
						}
					}
					// the descriptor goes to the controller as it is: it hosts the
					// transport in its worker (or in this frame, `host: 'page'`)
					let frameAncestors: string[];
					if (slots.length) {
						frameAncestors = new Array<string>(slots.length + 2);
						frameAncestors[0] = hostOrigin;
						frameAncestors[1] = location.origin;
						for (let i = 0; i < slots.length; i++)
							frameAncestors[i + 2] = slots[i];
					} else {
						frameAncestors = [hostOrigin];
					}
					const controllerOptions: ConstructorParameters<
						typeof StompController
					>[0] = {
						serviceworker: registration,
						transport: onProxyOrigin(init.transport),
						directory: init.directory,
						id: init.id,
						codec: init.codec,
						userAgent: init.userAgent,
						frameAncestors,
						// the hub of the site pool: the proxied frames are the
						// host page's, of the host's origin
						sitePool: false,
						// (whose frames, this frame's siblings, the agent of the
						// documents out of its reach finds: ./apart.ts)
						framesUp: 1,
						onIsolationWanted: (client) =>
							void rpc.call('isolationWanted', client).catch(ignore),
						openTab: !!init.openTab,
						// the extensions' tabs are the host's frames
						extensionTabs: hostTabs((op, args) =>
							rpc.call('extensionTabs', { op, args }),
						),
						// (the host page's, which it found out: nothing to ask here)
						hostReload: init.hostReload ?? null,
						onHookError: (info: HookErrorInfo) => {
							rpc.call('hookError', info).catch(ignore);
						},
						// the host's page draws a site's FedCM account chooser
						identityRelay: async (
							request: IdentityChooserRequest,
							port: MessagePort,
						): Promise<number> =>
							(await rpc.call('identityChooser', { request, port }, [
								port,
							])) as number,
						// the Web Store's install and uninstall dialogs are the host page's
						extensionPromptRelay: async (
							request: ExtensionPromptRequest,
						): Promise<ExtensionPromptAnswer> =>
							(await rpc.call(
								'extensionPrompt',
								request,
							)) as ExtensionPromptAnswer,
						// the transport's notes go on the host's console, never this
						// frame's (the proxy origin's)
						debugTransport: init.debugTransport === true,
						onTransportNote: (note: TransportNote) => {
							rpc.call('transportNote', note).catch(ignore);
						},
					};
					if (init.profile) controllerOptions.profile = init.profile;
					if (init.sitePool) {
						controllerOptions.sitePool = init.sitePool;
						controllerOptions.siteHost = hostOrigin;
					}
					if (init.cache === false) controllerOptions.cache = false;
					if (init.allowInvalidJs === false)
						controllerOptions.allowInvalidJs = false;
					if (init.membrane === false) controllerOptions.membrane = false;
					if (init.serviceWorkers === false)
						controllerOptions.serviceWorkers = false;
					if (typeof init.serviceWorkerTimeout === 'number')
						controllerOptions.serviceWorkerTimeout = init.serviceWorkerTimeout;
					if (typeof init.serviceWorkerEventDelay === 'number')
						controllerOptions.serviceWorkerEventDelay =
							init.serviceWorkerEventDelay;
					// numbers only: the controller clamps them
					if (typeof init.rewriteWorkers === 'number')
						controllerOptions.rewriteWorkers = init.rewriteWorkers;
					if (typeof init.rewriteTimeout === 'number')
						controllerOptions.rewriteTimeout = init.rewriteTimeout;
					if (init.rules) controllerOptions.rules = init.rules;
					if (init.assets) controllerOptions.assets = init.assets;
					if (init.adblock !== undefined)
						controllerOptions.adblock = init.adblock;
					if (init.adblockLists)
						controllerOptions.adblockLists = init.adblockLists;
					if (init.obfuscateDom !== undefined)
						controllerOptions.obfuscateDom = init.obfuscateDom;
					if (init.names) controllerOptions.names = init.names;
					if (init.hooks) controllerOptions.hooks = init.hooks;
					if (init.errorPage) controllerOptions.errorPage = init.errorPage;
					if (init.fedcmTesting) controllerOptions.fedcmTesting = true;
					// a site's permission request the host asks the user about
					if (init.permissionPrompt) {
						controllerOptions.onPermissionRequest = (
							request: PermissionRequest,
						): Promise<boolean | null> => {
							const payload: {
								origin: string;
								permission: string;
								client?: string;
							} = {
								origin: request.origin,
								permission: request.permission,
							};
							if (request.client) payload.client = request.client;
							return rpc.call('permission', payload);
						};
					}
					// the host asks the user: every prompt goes on to it, with
					// the port that says the page gave up
					if (init.passkeys) {
						controllerOptions.passkeyRelay = {
							config: {
								uv: init.passkeys.uv === true,
								testing: init.passkeys.testing === true,
							},
							async prompt(
								request: PasskeyPrompt,
								port: MessagePort,
							): Promise<PasskeyAnswer | null> {
								return (await rpc.call('passkeyPrompt', { request, port }, [
									port,
								])) as PasskeyAnswer | null;
							},
							async focused(client: string): Promise<boolean> {
								return (await rpc.call('passkeyFocused', client)) === true;
							},
						};
					}
					// the host's request log travels SW -> here -> host
					if (init.requestLog) {
						controllerOptions.onRequest = (info: RequestInfo) => {
							rpc.call('request', info).catch(ignore);
						};
					}
					controller = new StompController(controllerOptions);
					// the extensions' hub tells the host what changed
					controller.addEventListener('extensions', (event) => {
						rpc
							.call(
								'extensionChange',
								(event as CustomEvent<ExtensionsChange>).detail,
							)
							.catch(ignore);
					});
					// the host mirrors `stale` and its two events
					controller.addEventListener('stale', (event) => {
						rpc
							.call('stale', (event as CustomEvent<StaleInfo>).detail)
							.catch(ignore);
					});
					controller.addEventListener('rebind', () => {
						rpc.call('stale', null).catch(ignore);
					});
					// and every takeover of a newer service worker: the host's
					// frames send again a navigation it may have lost
					controller.onHandover(() => {
						rpc.call('handover', undefined).catch(ignore);
					});
					// and every navigation its worker answered with no document,
					// which a frame of the host's may have been sent on
					controller.addEventListener('stayed', (event) => {
						rpc
							.call('stayed', (event as CustomEvent<string>).detail)
							.catch(ignore);
					});
					// and `carrier`, with its event
					controller.addEventListener('carrier', (event) => {
						rpc
							.call('carrier', (event as CustomEvent<CarrierInfo>).detail)
							.catch(ignore);
					});
					// a worker that could not install is the host's error, as before
					await Promise.all([activating, controller.wait()]);
					return [
						{
							config: controller.config,
							stale: controller.stale,
							carrier: controller.carrier,
							sites: controller.siteOrigins,
						},
						EMPTY_TRANSFER,
					];
				},
				route: async (url) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.route(url), EMPTY_TRANSFER];
				},
				siteOrigin: async (url) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.siteOrigin(url), EMPTY_TRANSFER];
				},
				unroute: async (url) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.unroute(url), EMPTY_TRANSFER];
				},
				suggest: async ({ text, engine, endpoint, limit }) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [
						await controller.suggest(text, { engine, endpoint, limit }),
						EMPTY_TRANSFER,
					];
				},
				// kept here, and by every slot's agent, for the documents of
				// their origins (./geometry.ts)
				geometry: async (geometry) => {
					if (controller) await controller.shareGeometry(geometry);
					else shareGeometry(window, geometry);
					return [null, EMPTY_TRANSFER];
				},
				viewport: async ([width, height, origin, colorScheme]) => {
					if (typeof origin === 'string' && controller?.siteOriginKnown(origin))
						await controller.siteViewport(
							origin,
							Number(width),
							Number(height),
							schemeOf(colorScheme),
						);
					else
						controller?.reportViewport(
							Number(width),
							Number(height),
							schemeOf(colorScheme),
						);
					return [null, EMPTY_TRANSFER];
				},
				setTransport: async (descriptor) => {
					if (!controller) throw new Error('Controller is not initialised');
					// the worker swaps by descriptor; a page-hosted transport (the
					// host asked for it, or the worker fell back) takes an instance
					if (controller.transportHost === 'worker')
						await controller.setTransport(onProxyOrigin(descriptor));
					else await controller.setTransport(await loadTransport(descriptor));
				},
				frameInfo: async (asked) => {
					const { index, origin } = framed(asked);
					const win = historyWindow(index);
					if (!win) {
						// the site pool: a document of a slot, which its agent reads;
						// a document of this origin out of this realm's reach, the
						// agent of its cluster (./apart.ts)
						const info =
							origin && controller?.siteOriginKnown(origin)
								? await controller.siteFrameInfo(origin, index)
								: apartFrame(index)
									? await controller!.apartInfo([index])
									: null;
						return [
							info ?? {
								url: null,
								title: null,
								canGoBack: null,
								canGoForward: null,
							},
							EMPTY_TRANSFER,
						];
					}
					const client = (
						win as unknown as Record<string, { url?: { toString(): string } }>
					)[clientName()];
					return [
						{
							url: client?.url ? client.url.toString() : null,
							title: win.document?.title ?? null,
							canGoBack: canTraverse(win, 'back'),
							canGoForward: canTraverse(win, 'forward'),
						},
						EMPTY_TRANSFER,
					];
				},
				clearCache: async () => {
					if (!controller) throw new Error('Controller is not initialised');
					await controller.clearCache();
				},
				rules: async (rules) => {
					if (!controller) throw new Error('Controller is not initialised');
					await controller.setRules(rules);
				},
				dnr: async (command) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.dnr(command), EMPTY_TRANSFER];
				},
				shields: async (list) => {
					if (!controller) throw new Error('Controller is not initialised');
					controller.shields.replace(list);
				},
				adblock: async ({ lists }) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.setAdblockLists(lists), EMPTY_TRANSFER];
				},
				adblockToggle: async (adblock) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.setAdblock(adblock), EMPTY_TRANSFER];
				},
				adblockRefresh: async () => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.refreshAdblockLists(), EMPTY_TRANSFER];
				},
				cookies: async (command) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.cookieCommand(command), EMPTY_TRANSFER];
				},
				forgetStorage: async (origin) => {
					if (!controller) throw new Error('Controller is not initialised');
					await controller.forgetStorage(origin);
				},
				forgetProfile: async (id) => {
					if (controller && checkProfile(id) === controller.profile)
						throw new Error('A controller cannot forget its own profile');
					return [await forgetProfile(id), EMPTY_TRANSFER];
				},
				passkeys: async (command) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.passkeyCommand(command), EMPTY_TRANSFER];
				},
				goneClients: async (clients) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.goneClients(clients), EMPTY_TRANSFER];
				},
				extensions: async ({ call, args }) => {
					if (!controller) throw new Error('Controller is not initialised');
					return [await controller.extensionCall(call, args), EMPTY_TRANSFER];
				},
				frameActivated: async ({ index, token, nested, origin }) => {
					const win = historyWindow(index);
					if (!win && origin && controller?.siteOriginKnown(origin))
						await controller.siteActivated(
							origin,
							index,
							String(token),
							nested === true,
						);
					else if (!win && apartFrame(index))
						controller!.apartActivated([index], String(token), nested === true);
					else noteActivation(win, String(token), nested === true);
					return [null, EMPTY_TRANSFER];
				},
				frameHistory: async ({ index, origin, run, op }) => {
					if (!controller) return [null, EMPTY_TRANSFER];
					// the site pool: what every agent (and this realm) keeps of the
					// frame's runs
					if (origin === '*') {
						if (op.kind !== 'expect') return [null, EMPTY_TRANSFER];
						controller.siteTell(Number(index), op);
						origin = location.origin;
					}
					if (controller.siteOriginKnown(origin))
						return [
							await controller.siteHistory(origin, Number(index), run, op),
							EMPTY_TRANSFER,
						];
					if (origin !== location.origin) return [null, EMPTY_TRANSFER];
					// the host's Stop: this origin's worker drops the navigation
					// the host sent the frame
					if (op.kind === 'stop' && op.routed)
						await controller.stopNavigation(op.routed, true).catch(ignore);
					// a run of this origin's (a site shown without the pool): the
					// host's frame, which is this frame's sibling
					let win: Window | undefined;
					try {
						win = window.parent[Number(index)] as Window | undefined;
					} catch (error) {
						// a frame that went away
					}
					return [
						win && win !== window
							? await answerRun(win, run, op, clientName())
							: null,
						EMPTY_TRANSFER,
					];
				},
				frameCommand: async ({ index, command, origin, routed }) => {
					// the host's Stop: the navigation it sent the frame (the host
					// set its src: the frame's own stop does not reach it) is
					// dropped by this origin's worker while it waits for its answer
					if (command === 'stop' && routed)
						await controller?.stopNavigation(routed, true).catch(ignore);
					const win = historyWindow(index);
					if (!win) {
						// a document of this origin out of this realm's reach: the
						// agent of its cluster steps it (./apart.ts)
						if (
							apartFrame(index) &&
							!(origin && controller?.siteOriginKnown(origin))
						) {
							const done =
								(await controller!.apartCommand([index], command)) === true;
							// (the worker hears of a typed address only where the
							// agent reached the document it leaves: a new tab still
							// on the host's about:blank is navigated as before)
							if (done && command === 'typed' && routed)
								await controller?.typed(routed).catch(ignore);
							return [done, EMPTY_TRANSFER];
						}
						// the site pool: a document of a slot, stepped by its agent
						if (!origin || !controller?.siteOriginKnown(origin))
							return [false, EMPTY_TRANSFER];
						return [
							(await controller.siteCommand(origin, index, command)) === true,
							EMPTY_TRANSFER,
						];
					}
					if (command === 'typed') {
						noteBrowserNavigation(win);
						if (routed) await controller?.typed(routed).catch(ignore);
						return [true, EMPTY_TRANSFER];
					}
					if (command === 'reload' || command === 'hardReload') {
						await reloadWindow(win, command === 'hardReload');
						return [true, EMPTY_TRANSFER];
					}
					if (command === 'stop') return [stopWindow(win), EMPTY_TRANSFER];
					return [await traverse(win, command), EMPTY_TRANSFER];
				},
			},
			REMOTE_RPC,
			(data, transfer) => window.parent.postMessage(data, hostOrigin, transfer),
		);

		let answered = false;
		/** the embedder's origin is known: serve the page, or refuse it */
		const meet = (origin: string) => {
			if (!allowed(origin)) return refuse(origin);
			hostOrigin = origin;
			rpc.call('ready', undefined).catch(ignore);
		};
		window.addEventListener('message', (event) => {
			if (event.source !== window.parent) return;
			// the page's answer to the hello: the browser says its origin
			if (!hostOrigin && atLoad === null) {
				const data = event.data as Record<string, unknown> | null;
				if (!answered && data?.[FRAME_HELLO] === true) {
					answered = true;
					meet(event.origin);
				}
				return;
			}
			if (!hostOrigin || event.origin !== hostOrigin) return;
			rpc.receive(event.data);
		});

		if (atLoad !== null) meet(atLoad);
		else window.parent.postMessage({ [FRAME_HELLO]: true }, '*');
	}
}
