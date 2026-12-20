import { LazyWeakSet } from '../ownCollections';
import type DocumentClient from './Client';

type Focusable = { focus(): void };

const EMPTY: unknown[] = [];
const AUTOFOCUS_ARG: unknown[] = ['[autofocus]'];
const TARGET_ARG: unknown[] = [':target'];
const STYLESHEET_ARG: unknown[] = ['link[rel~=stylesheet i]'];

/**
 * A page's autofocus, which natively the browser runs for it: the proxied
 * top is a frame of the host's page, and Chrome runs autofocus for its top
 * document only, the host's. There the address bar has the focus (Chrome
 * drops the candidates), and in the demo's isolation mode the frame is of
 * another origin, where it refuses them outright ("Blocked autofocusing on
 * a <input> element in a cross-origin subframe"). So Bing's search box,
 * which a user types into as the page appears, had no focus. Natively the
 * page is a top, and its autofocus candidates are flushed at a rendering
 * update (HTML's flush autofocus candidates): once per document, nothing
 * when something has the focus by then or the document is at a fragment's
 * target, after its style sheets have loaded, the first candidate that
 * takes the focus. Returns what to call once the document's tree changed
 * (the Navigate module's observer), or null in a real top.
 */
export function autofocusFlush(client: DocumentClient): (() => void) | null {
	const global = client.global;
	if (client.proxiedTop !== global || client.parent === global) return null;
	const document = global.document;
	const proto = global.Document.prototype;
	const all = proto.querySelectorAll;
	const one = proto.querySelector;
	const get = (of: object, name: string) =>
		Reflect.getOwnPropertyDescriptor(of, name)!.get!;
	const activeGet = get(proto, 'activeElement');
	const bodyGet = get(proto, 'body');
	const readyGet = get(proto, 'readyState');
	const link = global.HTMLLinkElement.prototype;
	const sheetGet = get(link, 'sheet');
	const disabledGet = get(link, 'disabled');
	const isPrototypeOf = Object.prototype.isPrototypeOf;
	// taken now, before the page can replace them
	const focuses: [object, () => void][] = [];
	for (const name of ['HTMLElement', 'SVGElement', 'MathMLElement']) {
		const type = (
			global as unknown as Record<string, { prototype: Focusable }>
		)[name];
		if (type) focuses.push([type.prototype, type.prototype.focus]);
	}
	const frame = global.requestAnimationFrame;
	const call = (target: Function, that: unknown, args: unknown[] = EMPTY) =>
		Reflect.apply(target, that, args);
	const unfocused = () => {
		const active = call(activeGet, document);
		return !active || active === call(bodyGet, document);
	};
	const tried = new LazyWeakSet<Element>();
	let processed = false;
	let scheduled = false;
	const flush = () => {
		scheduled = false;
		if (processed) return;
		const candidates = call(
			all,
			document,
			AUTOFOCUS_ARG,
		) as NodeListOf<Element>;
		let first = -1;
		for (let i = 0; i < candidates.length; i++) {
			if (!tried.has(candidates[i])) {
				first = i;
				break;
			}
		}
		if (first === -1) return;
		if (!unfocused() || call(one, document, TARGET_ARG)) {
			processed = true;
			return;
		}
		// a style sheet still loading: the next update
		if (call(readyGet, document) !== 'complete') {
			const links = call(
				all,
				document,
				STYLESHEET_ARG,
			) as NodeListOf<HTMLLinkElement>;
			for (let i = 0; i < links.length; i++) {
				const element = links[i];
				if (!call(sheetGet, element) && !call(disabledGet, element)) {
					schedule();
					return;
				}
			}
		}
		for (let i = first; i < candidates.length; i++) {
			const element = candidates[i];
			if (tried.has(element)) continue;
			tried.add(element);
			for (let j = 0; j < focuses.length; j++) {
				const entry = focuses[j];
				if (call(isPrototypeOf, entry[0], [element])) {
					call(entry[1], element);
					break;
				}
			}
			if (!unfocused()) {
				processed = true;
				return;
			}
		}
	};
	const FLUSH_ARG: unknown[] = [flush];
	const schedule = () => {
		if (processed || scheduled) return;
		scheduled = true;
		call(frame, global, FLUSH_ARG);
	};
	return schedule;
}
