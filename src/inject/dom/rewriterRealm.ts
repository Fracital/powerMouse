import type { RewriterLib } from '../../rewriterLight';
import { LIGHT_FACTORY } from '../../version';
import { trustedScript } from '../trusted';

/** the name the realm's factory is assigned to while its script runs */
const REALM_FACTORY = '$stomp$realm';

// taken when the bundle loads, before any hook or page code runs: the realm
// is made through the browser's own methods, so no hook of ours (the IFrame
// module injects a client into new frames) and no page code sees the frame
const createElement = Document.prototype.createElement;
const appendChild = Node.prototype.appendChild;
const removeChild = Node.prototype.removeChild;
const attachShadow = Element.prototype.attachShadow;
const documentElementGet = Reflect.getOwnPropertyDescriptor(
	Document.prototype,
	'documentElement',
)!.get!;
const contentWindowGet = Reflect.getOwnPropertyDescriptor(
	HTMLIFrameElement.prototype,
	'contentWindow',
)!.get!;
const toSource = Function.prototype.toString;
const setAttribute = Element.prototype.setAttribute;
const textContentSet = Reflect.getOwnPropertyDescriptor(
	Node.prototype,
	'textContent',
)!.set!;
// an HTML script's own: under Trusted Types the text it is given as a
// trusted value is what the script runs (Node's leaves it refused)
const scriptTextSet = Reflect.getOwnPropertyDescriptor(
	HTMLScriptElement.prototype,
	'text',
)!.set!;
const EMPTY: unknown[] = [];
const IFRAME_ARG = ['iframe'];
const DIV_ARG = ['div'];
const SCRIPT_ARG = ['script'];
// (with no prototype: the init's other members are read from it,
// and a getter of the page's on Object.prototype would run)
const CLOSED_SHADOW_ARGS = [
	Object.freeze({ __proto__: null, mode: 'closed' } as ShadowRootInit),
];
const FACTORY_SLOT = Object.freeze({
	__proto__: null,
	value: undefined,
	writable: true,
	configurable: true,
}) as PropertyDescriptor;

/**
 * The rewriter library (src/rewriterLib.ts) in a realm of its own, for a
 * proxied top and every frame under it (src/inject/rewriter.ts), or for
 * the documents of a slot of the site pool that have no top in reach (a
 * slot's agent makes it, src/controller/slotLibrary.ts), or null when one
 * cannot be made (a document whose script policy refuses eval: a sandbox
 * without allow-scripts, sandbox.ts).
 *
 * The realm is an about:blank frame's, made in `document` and removed again
 * before this returns, with the browser's methods taken when the bundle
 * loaded, so no page code runs meanwhile: no page can reach it, so no page
 * can change what its code reads (a page that replaces
 * `String.prototype.slice` in its own realm changes nothing here), and no
 * frame of one site can reach the realm of another's through it. The
 * library is evaluated there while the frame is in the document: a removed
 * frame's realm still runs code, but the DOM globals it would look up later
 * (URL, atob) are gone, so the library takes those when it is evaluated
 * (src/libGlobals.ts). What the realm holds is the library and the last
 * call's context, nothing of any one site's (rewriterLib.ts).
 */
export function createRewriterRealm(
	document: Document,
	/** the factory of the library: the light one's (src/inject/rewriter.ts lightFactory), asked for here; it may throw */
	given: () => (realm?: Record<string, unknown>) => RewriterLib,
	/**
	 * The document's nonce, where its policy refuses code made from a
	 * string (src/csp.ts): the frame inherits the policy, and the factory's
	 * text runs there as a script that carries it
	 */
	nonce: string | null = null,
	/**
	 * The page's code may have run in `document` (a top makes its library
	 * the first time a rewrite needs it: DocumentClient #topLibrary): the
	 * frame goes in the closed shadow root of an element of its own, where
	 * the page has no way to it. Its load event, which inserting it fires
	 * before the call returns, is not composed and ends at the shadow root
	 * (a listener of the document's would hear it and could read the
	 * frame's window before the library is in it), the window's `frames`
	 * and `length` leave it out, and an observer of the document sees only
	 * that element, which the caller keeps from the page's observers
	 */
	hidden = false,
): RewriterLib | null {
	let root: Node | null = null;
	// what goes in the document: the frame, or the element whose shadow root holds it
	let placed: Element | null = null;
	try {
		const factory = given();
		// (a document just opened has no root yet while the page is written
		// as its markup comes, and its first rewrite is the top's first need
		// of the library: what goes in is its root for as long as this runs)
		root =
			(Reflect.apply(documentElementGet, document, EMPTY) as Element | null) ??
			document;
		const frame = Reflect.apply(
			createElement,
			document,
			IFRAME_ARG,
		) as HTMLIFrameElement;
		if (hidden) {
			const host = Reflect.apply(createElement, document, DIV_ARG) as Element;
			Reflect.apply(
				appendChild,
				Reflect.apply(attachShadow, host, CLOSED_SHADOW_ARGS),
				[frame],
			);
			placed = host;
		} else placed = frame;
		Reflect.apply(appendChild, root, [placed]);
		const realm = Reflect.apply(contentWindowGet, frame, EMPTY) as
			(typeof globalThis & { eval: (code: string) => unknown }) | null;
		if (!realm) return null;
		// the library's own text, which names nothing of this bundle's
		const source = `(${Reflect.apply(toSource, factory, EMPTY)})`;
		const make =
			nonce === null
				? realm.eval(trustedScript(source))
				: libraryFactoryFromScript(
						realm.document,
						`${REALM_FACTORY}=${source};`,
						nonce,
						REALM_FACTORY,
						realm,
					);
		if (typeof make !== 'function') return null;
		const lib = make() as RewriterLib;
		return typeof lib === 'object' && lib !== null ? lib : null;
	} catch (error) {
		return null;
	} finally {
		if (root && placed)
			try {
				Reflect.apply(removeChild, root, [placed]);
			} catch (error) {
				// not in the document after all
			}
	}
}

/**
 * The rewriter library's factory from the asset's `text`, run in this
 * realm's `document` as a script with its script policy's `nonce`: for a
 * document whose policy refuses eval (a sandbox without allow-scripts,
 * sandbox.ts), where the library cannot make it from the text itself
 * (src/rewriterLight.ts). The shell's own scripts run the same way. The
 * text assigns the factory to a name (src/version.ts LIBRARY_FACTORY),
 * which is made here, not enumerable, and is gone again with the script's
 * element before this returns: an inline script runs as it is inserted,
 * and it is inserted with the browser's own methods, which no hook of ours
 * and no observer sees first. Null when the script did not run.
 */
export function libraryFactoryFromScript(
	document: Document,
	text: string,
	nonce: string,
	/** the name the text assigns (the light library's, the deferred parts') */
	name: string = LIGHT_FACTORY,
	/** the realm `document` is of, where the name is made (this one's by default) */
	global: typeof globalThis = globalThis,
): Function | null {
	let root: Node | null = null;
	let script: Element | null = null;
	try {
		// (a document just opened has no root yet, while the page is written
		// as its markup comes: the script is its root for as long as it runs)
		root =
			(Reflect.apply(documentElementGet, document, EMPTY) as Element | null) ??
			document;
		script = Reflect.apply(createElement, document, SCRIPT_ARG) as Element;
		Reflect.apply(setAttribute, script, ['nonce', nonce]);
		try {
			Reflect.apply(scriptTextSet, script, [trustedScript(text)]);
		} catch (error) {
			// an XML document's script
			Reflect.apply(textContentSet, script, [text]);
		}
		Reflect.defineProperty(global, name, FACTORY_SLOT);
		Reflect.apply(appendChild, root, [script]);
		const made: unknown = Reflect.getOwnPropertyDescriptor(global, name)?.value;
		return typeof made === 'function' ? made : null;
	} catch (error) {
		return null;
	} finally {
		Reflect.deleteProperty(global, name);
		if (root && script)
			try {
				Reflect.apply(removeChild, root, [script]);
			} catch (error) {
				// not in the document after all
			}
	}
}
