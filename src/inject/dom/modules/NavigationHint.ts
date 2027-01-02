import {
	NAVIGATION_HINT,
	type NavigationHintMessage,
} from '../../../transport/messages';
import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import { unrouteURL } from '../../modules/Unroute';
import { activationState } from '../activation';
import DocumentClient, { addDocumentOpenListener } from '../Client';
import { deferred } from '../deferred';
import type { DeferredParts } from '../deferredParts';
import { destinationURL } from '../freshContext';
import { clickedLink } from '../links';

// a window's opener as the browser has it, taken when the bundle runs
const nativeOpener = Reflect.getOwnPropertyDescriptor(window, 'opener')!.get!;
function isRefusedInvalidUri(uri: string): boolean {
	const marker = uri.indexOf('.refused.invalid');
	if (marker === -1) return false;
	const sep = uri.indexOf('://');
	if (sep <= 0) return false;
	for (let i = 0; i < sep; i++) {
		const c = uri.charCodeAt(i);
		if (c < 97 || c > 122) return false;
	}
	const start = sep + 3;
	const slash = uri.indexOf('/', start);
	const limit = slash === -1 ? uri.length : slash;
	if (marker < start || marker + 16 > limit) return false;
	let pos = marker;
	while (pos !== -1 && pos + 16 <= limit) {
		const end = pos + 16;
		if (end < uri.length) {
			const next = uri.charCodeAt(end);
			if (next === 58 || next === 47) return true;
		}
		pos = uri.indexOf('.refused.invalid', pos + 1);
	}
	return false;
}

/**
 * Tells the service worker, before a document's navigation leaves it, who
 * started it (NAVIGATION_HINT): the worker sees a navigation's referrer
 * only, and a document that sends none (about:blank, a no-referrer policy)
 * would look like the user's own from the host. Also whether the page had
 * user activation, for Sec-Fetch-User. Sent through the nearest routed
 * document of this one's origin, which the worker can verify; for a popup
 * opened without a URL that is the opener's. From the Navigation API's
 * navigate event, link activation and form submission (which may navigate
 * another browsing context, and in an initial about:blank document, which
 * fires no navigate events), the location hooks (`hint`, which also run
 * when another window navigates this one), and a frame's src the page sets.
 *
 * It also says which of the page's policies judge the navigation's later
 * hops (src/csp.ts): a form's form-action, a frame's parent's frame-src,
 * and a frame's real ancestors (its document's frame-ancestors), which
 * the worker applies (src/server/contentPolicies.ts). What they refuse of
 * the navigation itself is refused here, before it starts: a submission
 * goes to a refusal URL (DocumentClient.refusalURL) the browser's copy of
 * the form-action refuses, a frame's own navigation to one its parent's
 * frame-src refuses, and the browser refuses and reports it as natively.
 */
export default class NavigationHintModule extends Module<DocumentClient> {
	/** tell the worker this document is about to navigate to `url` (the real URL), a frame with its allow attribute and its policies: set by apply */
	hint: (
		url: string,
		allow?: string,
		csp?: NavigationHintMessage['csp'],
		/**
		 * the navigation may open a window (a popup) this document makes:
		 * true for window.open, a link's or a form's target and whether a
		 * modifier key opens a new window
		 */
		opens?: true | [target: string | null, modifier: boolean],
	) => void = () => {};
	/** the real URL a frame's src was set to by its parent, which judged it (set by the parent on this document's module) */
	judged: string | null = null;
	/**
	 * This document is a frame's and a navigate event says it goes to
	 * `destination` (the page's URL): its parent's frame-src judges it. True
	 * when it refused it (the navigation is cancelled, kept from the page's
	 * listeners, and made again to a refusal URL), false when it goes on and
	 * the worker was told, null when the navigation is none of a frame's to
	 * judge. Set by apply.
	 */
	judgeFrame: (event: Event, destination: string) => boolean | null = () =>
		null;
	apply() {
		const moduleClient = this.client;
		const global = moduleClient.global as typeof globalThis & {
			navigation?: EventTarget;
		};
		const navigation = global.navigation;
		// as they are now, before the page could replace them
		const opener = (() => {
			try {
				return global.opener as typeof globalThis | null;
			} catch (error) {
				return null;
			}
		})();
		const openerRouted = (): DocumentClient | null => {
			try {
				const openerClient = (opener as Record<string, unknown> | null)?.[
					moduleClient.names.client
				] as DocumentClient | undefined;
				return (openerClient?.routedClient() as DocumentClient | null) ?? null;
			} catch (error) {
				// an opener of another origin: not ours
				return null;
			}
		};
		const voucher = (): DocumentClient | null => {
			const ownRouted = moduleClient.routedClient() as DocumentClient | null;
			if (ownRouted === moduleClient) return ownRouted;
			const own = moduleClient.url.url.origin;
			if (ownRouted && ownRouted.url.url.origin === own) return ownRouted;
			const openerClient = openerRouted();
			return openerClient && openerClient.url.url.origin === own
				? openerClient
				: null;
		};
		const send = (this.hint = (
			url: string,
			allow?: string,
			csp?: NavigationHintMessage['csp'],
			opens?: true | [string | null, boolean],
		) => {
			const routed = voucher();
			// what the worker decides a top-level navigation's opener policy
			// by (../openerFacts.ts): only for a window this document opens,
			// or a navigation of a real top the proxy has
			let coop: NavigationHintMessage['coop'];
			try {
				const top = global.top as unknown as Record<string, unknown> | null;
				if (opens || (top && moduleClient.names.client in top))
					coop = deferred('openerFacts')(moduleClient, opens, nativeOpener);
			} catch (error) {
				// a document going away, or the host's top of another origin
			}
			if (!routed) {
				// a popup of another site than its opener's that no worker
				// controls (in Chrome 157 a popup that stays in its opener's
				// group has no controller): the opener's routed document
				// carries the opener policy facts alone, which are the
				// window's, not the initiator's
				const carrier = coop && (moduleClient.routedClient() ?? openerRouted());
				carrier?.postToWorker({
					[NAVIGATION_HINT]: {
						directory: carrier.directory,
						url,
						coopOnly: true,
						coop,
					},
				});
				return;
			}
			// the document's own, as natively (./activation.ts), or for a
			// navigation another document makes of this window in the call
			// (navigateOther), that document's: the browser takes the
			// initiator's, and this window's own is none (a popup opened
			// without a URL has had no input)
			const told = moduleClient.initiatorActivation;
			const activated =
				told?.url === url
					? told.active
					: (activationState(moduleClient) & 1) !== 0;
			let opensOther = false;
			if (opens === true) {
				opensOther = true;
			} else if (opens) {
				if (opens[1]) {
					opensOther = true;
				} else {
					const t = opens[0] ?? '';
					const len = t.length;
					if (len > 0) {
						if ((len !== 4 && len !== 5 && len !== 7) || t.charCodeAt(0) !== 95) {
							opensOther = true;
						} else if (t !== '_self' && t !== '_top' && t !== '_parent') {
							const low = t.toLowerCase();
							opensOther =
								low !== '_self' && low !== '_top' && low !== '_parent';
						}
					}
				}
			}
			const hint: Record<string, unknown> = {
				directory: routed.directory,
				url,
				activated,
				nested: moduleClient.nestedRoute,
				own: routed === moduleClient,
			};
			if (allow !== undefined) hint.allow = allow;
			// (a target or a modifier: another window may navigate)
			if (opensOther) hint.opens = true;
			if (csp) hint.csp = csp;
			if (coop) hint.coop = coop;
			routed.postToWorker({ [NAVIGATION_HINT]: hint });
		});
		// a frame's navigation is its parent's frame-src's to judge, whoever
		// started it; the src its parent set it judged itself
		const judgeFrame = (this.judgeFrame = (event, destination) => {
			const navigate = event as Event & { navigationType?: string };
			const parent = moduleClient.parentClient();
			if (!parent) return judgeAcross?.(event, destination) ?? null;
			// (the destination reads as the page's URL, a route's real one;
			// a refusal URL is one already)
			const real = unrouteURL(moduleClient, destination);
			if (
				!real ||
				!(real.startsWith('https:') || real.startsWith('http:')) ||
				isRefusedInvalidUri(real) ||
				navigate.navigationType === 'traverse'
			)
				return null;
			const hash = real.indexOf('#');
			const judged = this.judged === (hash === -1 ? real : real.slice(0, hash));
			this.judged = null;
			let parsedReal: URL;
			try {
				parsedReal = new URL(real);
			} catch {
				return null;
			}
			const refused = judged
				? null
				: parent.loadRefusal('frame-src', parsedReal, true);
			if (refused !== null && navigate.cancelable) {
				// (the page's listeners hear of the navigation once: when it
				// goes to the refusal URL, which reads as this destination)
				event.preventDefault();
				event.stopImmediatePropagation();
				// (a Location's methods are its own: the page cannot replace them)
				if (navigate.navigationType === 'replace')
					global.location.replace(refused);
				else global.location.assign(refused);
				return true;
			}
			send(destination, undefined, {
				policies: parent.hopPolicies('frame-src') ?? [],
				ancestors: moduleClient.ancestorOrigins(),
				parent: true,
				required: parent.requiredCSP(moduleClient.nativeFrameElement()),
			});
			return false;
		});
		// the site pool: a frame whose parent is a document of another slot,
		// which it cannot reach (a deferred part, ../siteEvents.ts judgeAcross;
		// made only under a pool)
		const judgeAcross = this.client.sites
			? (event: Event, destination: string) =>
					this.client.scriptFacts.framed &&
					(global.parent as unknown) !== global
						? deferred('judgeAcross')(this.client, event, destination, send)
						: null
			: null;
		navigation?.addEventListener('navigate', (event) => {
			const navigate = event as Event & {
				destination?: { url: string; sameDocument: boolean };
			};
			if (!navigate.destination || navigate.destination.sameDocument) return;
			// as the browser has it, read as the page's URL (the page's own
			// getter reads a refusal URL as the URL it stands for, Readback)
			const routed = destinationURL(navigate.destination);
			const destination =
				routed === null
					? navigate.destination.url
					: (unrouteURL(moduleClient, routed) ?? routed);
			if (judgeFrame(event, destination) === null) send(destination);
		});
		// a link says where it goes when activated: the navigation may be
		// another browsing context's (a target), and an initial about:blank
		// document (a popup opened without a URL, a new frame) fires no
		// navigate events at all
		const onClick = (event: Event) => {
			const link = clickedLink(global, event);
			if (!link) return;
			// the page's view: the real URL
			const url = link.href;
			const mouse = event as MouseEvent;
			if (url.startsWith('https:') || url.startsWith('http:'))
				send(url, undefined, undefined, [
					link.getAttribute('target'),
					event.type === 'auxclick' ||
						mouse.ctrlKey ||
						mouse.metaKey ||
						mouse.shiftKey,
				]);
		};
		// A form's submission is about to be made, wherever it goes (a named
		// popup or frame navigates for this document, under this document's
		// activation): the worker is told, and the page's form-action judges
		// it (../formSubmissions.ts, a deferred part made at a document's
		// first submission). Without the part nothing is submitted: a submit
		// event is cancelled with the browser's preventDefault, taken before
		// the page could replace it, and submit() throws the part's error
		const preventDefault = global.Event.prototype.preventDefault;
		const onSubmit = (event: Event) => {
			const form = event.target;
			if (!(form instanceof global.HTMLFormElement)) return;
			let submitted: DeferredParts['formSubmitted'];
			try {
				submitted = deferred('formSubmitted');
			} catch (error) {
				Reflect.apply(preventDefault, event, []);
				return;
			}
			submitted(
				moduleClient,
				send,
				form,
				(event as SubmitEvent).submitter as
					HTMLButtonElement | HTMLInputElement | null,
				event,
			);
		};
		// submit() fires no submit event
		const proxyModule = moduleClient.getModule(ProxyModule)!;
		const nativeSubmit = global.HTMLFormElement.prototype.submit;
		global.HTMLFormElement.prototype.submit = proxyModule.wrapFunction(
			nativeSubmit,
			(target, that, args) => {
				let form = false;
				try {
					form = that instanceof global.HTMLFormElement;
				} catch (error) {
					// no form: the call throws on its own
				}
				// (the function that puts a refused one's action back)
				let restore: (() => void) | null = null;
				if (form) {
					const submitted = deferred('formSubmitted');
					try {
						restore = submitted(moduleClient, send, that, null);
					} catch (error) {
						// a throw while it was judged (a getter of the page's
						// form): the browser's submit() goes on
					}
				}
				try {
					return Reflect.apply(target, that, args);
				} finally {
					restore?.();
				}
			},
		);
		const listen = () => {
			global.addEventListener('click', onClick, true);
			global.addEventListener('submit', onSubmit, true);
		};
		listen();
		// document.open() drops a window's listeners
		addDocumentOpenListener(global, listen);
	}
}
