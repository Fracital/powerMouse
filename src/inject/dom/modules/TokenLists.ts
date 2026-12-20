import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import { LazyWeakMap } from '../../ownCollections';
import type DocumentClient from '../Client';
import { nativeElement } from './DOMHooks';

/**
 * The token lists whose attribute a hook keeps off the real element: an
 * iframe's `sandbox` (an opaque origin the service worker cannot serve) is
 * the proxy's on the real element and read back as the page wrote it. As
 * the constructor's name, the list's property and the attribute it
 * reflects.
 */
const HOOKED_LISTS: [string, string, string][] = [
	['HTMLIFrameElement', 'sandbox', 'sandbox'],
];

const EMPTY: unknown[] = [];
const ALWAYS = () => true;

// taken while the bundle's realm is untouched: a list is computed on a
// detached copy of the element, which no hook may see
const nativeCreateElement = Document.prototype.createElement;
const nativeOwnerDocument = Reflect.getOwnPropertyDescriptor(
	Node.prototype,
	'ownerDocument',
)!.get!;
const nativeLocalName = Reflect.getOwnPropertyDescriptor(
	Element.prototype,
	'localName',
)!.get!;
const nativeListGetters = new Map(
	HOOKED_LISTS.map(([ctor, property]) => [
		property,
		Reflect.getOwnPropertyDescriptor(
			(globalThis as any)[ctor]?.prototype ?? {},
			property,
		)?.get,
	]),
);

/**
 * A token list writes its attribute itself (`iframe.sandbox.add(flag)`,
 * `.toggle`, `.replace`, `.remove`, `.value = x`): no attribute hook sees
 * it. reCAPTCHA sets its anchor frame's sandbox attribute, then adds each
 * newer flag the browser supports that way, so the frame was really
 * sandboxed with the added flags alone: an opaque origin, whose navigation
 * skipped the service worker and reached the proxy server (a 404), with no
 * scripts. A call on a hooked list is made on a detached copy holding the
 * page's value, so it returns and throws as it would natively, and its
 * result is written back through the page's setAttribute, where the hooks
 * and the page's observers see one write. The list the page reads is a
 * detached copy's too, kept holding the page's value (the getter and every
 * hook run on the attribute bring it up to date): the real attribute is the
 * proxy's (sandbox.ts), and the list is an array-like whose indexed reads no
 * hook can reach, so the copy's list is the one that reads as natively.
 */
export default class TokenListsModule extends Module<DocumentClient> {
	/** bring the list the page reads of `element` up to the page's `value` of its attribute (DOMAttributes' hook) */
	sync: (element: Element, value: string | null) => void = () => {};
	apply() {
		const global = this.client.global;
		const proxyModule = this.client.getModule(ProxyModule)!;
		// the page-facing pair: the page's value in, the hooks on the way out
		const pageGetAttribute = global.Element.prototype.getAttribute;
		const pageSetAttribute = global.Element.prototype.setAttribute;

		// the detached copy behind each element's list, as [copy, attribute]
		const copies = new LazyWeakMap<Element, [Element, string]>();
		const sync = (element: Element, value: string | null) => {
			const entry = copies.get(element);
			if (!entry) return;
			const [copy, attribute] = entry;
			if (value === null)
				Reflect.apply(nativeElement.removeAttribute, copy, [attribute]);
			else if (
				Reflect.apply(nativeElement.getAttribute, copy, [attribute]) !== value
			)
				Reflect.apply(nativeElement.setAttribute, copy, [attribute, value]);
		};
		this.sync = sync;

		// each hooked list is the same object every time its getter answers
		const owners = new LazyWeakMap<object, [Element, string, string]>();
		for (const [ctor, property, attribute] of HOOKED_LISTS) {
			const prototype = (global as any)[ctor]?.prototype;
			const descriptor =
				prototype && Reflect.getOwnPropertyDescriptor(prototype, property);
			if (!descriptor?.get) continue;
			Reflect.defineProperty(prototype, property, {
				...descriptor,
				get: proxyModule.wrapFunction(descriptor.get, (target, that, args) => {
					let entry = copies.get(that);
					if (!entry) {
						entry = [
							Reflect.apply(
								nativeCreateElement,
								Reflect.apply(nativeOwnerDocument, that, EMPTY),
								[Reflect.apply(nativeLocalName, that, EMPTY)],
							) as Element,
							attribute,
						];
						copies.set(that, entry);
					}
					sync(
						that,
						Reflect.apply(pageGetAttribute, that, [attribute]) as string | null,
					);
					const list = Reflect.apply(target, entry[0], args);
					if (typeof list === 'object' && list !== null)
						owners.set(list, [that, property, attribute]);
					return list;
				}),
			});
		}

		/**
		 * Run `target` on a detached copy of the owner's list holding the page's
		 * value; when `wrote` says the call updated the attribute, the copy's
		 * value is written to the owner as the page's own setAttribute.
		 */
		const onCopy = (
			owner: [Element, string, string],
			target: (...args: any[]) => any,
			that: unknown,
			args: ArrayLike<unknown>,
			wrote: (
				result: unknown,
				before: string | null,
				after: string | null,
			) => boolean,
		): unknown => {
			const [element, property, attribute] = owner;
			const getter = nativeListGetters.get(property);
			if (!getter) return Reflect.apply(target, that, args);
			const copy = Reflect.apply(
				nativeCreateElement,
				Reflect.apply(nativeOwnerDocument, element, EMPTY),
				[Reflect.apply(nativeLocalName, element, EMPTY)],
			) as Element;
			const before = Reflect.apply(pageGetAttribute, element, [attribute]) as
				string | null;
			if (before !== null)
				Reflect.apply(nativeElement.setAttribute, copy, [attribute, before]);
			const result = Reflect.apply(
				target,
				Reflect.apply(getter, copy, EMPTY),
				args,
			);
			const after = Reflect.apply(nativeElement.getAttribute, copy, [
				attribute,
			]) as string | null;
			if (after !== null && wrote(result, before, after))
				Reflect.apply(pageSetAttribute, element, [attribute, after]);
			return result;
		};

		const prototype = global.DOMTokenList.prototype;
		const methods: [
			string,
			(result: unknown, before: string | null, after: string | null) => boolean,
		][] = [
			// the update steps run unless there was no attribute and is no token
			['add', ALWAYS],
			['remove', ALWAYS],
			// a toggle that leaves the token where it was updates nothing; one
			// that adds or removes it always changes the value
			['toggle', (_result, before, after) => before !== after],
			// a replace of a token the list does not hold updates nothing
			['replace', (result) => result === true],
		];
		for (const [name, wrote] of methods) {
			const native = Reflect.get(prototype, name);
			if (typeof native !== 'function') continue;
			Reflect.set(
				prototype,
				name,
				proxyModule.wrapFunction(native, (target, that, args) => {
					const owner = owners.get(that);
					if (!owner) return Reflect.apply(target, that, args);
					return onCopy(owner, target, that, args, wrote);
				}),
			);
		}
		// `list.value = x` sets the attribute, whatever it held
		const value = Reflect.getOwnPropertyDescriptor(prototype, 'value');
		if (value?.set)
			Reflect.defineProperty(prototype, 'value', {
				...value,
				set: proxyModule.wrapFunction(value.set, (target, that, args) => {
					const owner = owners.get(that);
					if (!owner) return Reflect.apply(target, that, args);
					onCopy(owner, target, that, args, ALWAYS);
				}),
			});
	}
}
