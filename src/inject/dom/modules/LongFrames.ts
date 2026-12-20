import { scopePrefix } from '../../modules/Unroute';
import { LazyWeakMap } from '../../ownCollections';
import { codes, placeKept } from '../../positionMaps';
import {
	heldCodes,
	placeOf,
	type CodeMap,
	type Place,
} from '../../positionParts';
import { nativeScriptText, type default as DocumentClient } from '../Client';
import { nativeGetAttribute, nativeQuery } from '../longEntryNatives';
import type EntryTimingModule from './EntryTiming';
import type { Admit } from './EntryTiming';
import { markerPrefix } from './MutationObserver';

/** what the page reads of one script of a long animation frame */
interface ScriptView {
	/** whether the page hears of the script at all */
	shown: boolean;
	/** the script that ran is not the page's to know (the proxy's own): no source */
	anonymous: boolean;
	sourceURL: string;
	invoker: string;
}

/** an invoker that names an element by its `src` attribute: `IMG[src="..."].onload` */
const BY_SOURCE = /^([^[\]]*\[src=")(.*)("\]\.[^[\]."]*)$/s;
const EMPTY: [] = [];
const SRC_SELECTOR: [string] = ['[src]'];
const SRC_ARG: [string] = ['src'];
const INLINE_SCRIPTS_SELECTOR: [string] = ['script:not([src])'];
const SCRIPT_PROPS = [
	'invokerType',
	'sourceURL',
	'invoker',
	'window',
	'sourceFunctionName',
];

/**
 * A long animation frame names the scripts that ran in it, each with the
 * window it ran in: by the routed URL the browser loaded it from, and the
 * inject bundle's own for a callback the inject wraps. The page reads its
 * scripts' own URLs, and an element a handler is named by reads with the
 * `src` the page wrote. A script file of the proxy's own is not in the
 * list. A callback that started in the proxy's code and went on into the
 * page's (the reaction to a promise the inject made, as for fetch) stays,
 * without a source: the browser has only where it started.
 *
 * A frame also lists the scripts of other windows of its origin that ran
 * in it, each with that window (measured natively: a same-origin frame's
 * function run as its parent's callback is listed as a "descendant" with
 * the frame's window), and every proxied site is the proxy's one origin: a
 * script of a window that is not of the page's own origin, or not of its
 * page (the host's, another tab's), is left out, as the browser leaves
 * another origin's out.
 *
 * A script's `sourceCharPosition` is its function's place in the page's
 * text where the script is a file the service worker rewrote (the map its
 * rewrite carries), as the columns of an error's stack are, and in a script
 * of the page's markup, which the inject rewrote, where the map its rewrite
 * handed over puts it (kept by the hash of the text the browser ran).
 *
 * Made when a document's first long animation frame reaches its page
 * (EntryTiming): the handler of every such entry from then on.
 */
export function longFrames(
	client: DocumentClient,
	timing: EntryTimingModule,
): Admit {
	const global = client.global as typeof globalThis & Record<string, any>;
	const PageArray = global.Array as ArrayConstructor;
	const freeze = global.Object.freeze as typeof Object.freeze;
	const views = new LazyWeakMap<object, ScriptView>();
	const lists = new LazyWeakMap<object, object[]>();
	const natives = { __proto__: null } as unknown as Record<
		string,
		((this: object) => any) | undefined
	>;
	const read = (script: object, name: string) =>
		Reflect.apply(natives[name]!, script, EMPTY);
	const scope = scopePrefix(client);
	const slash = scope.indexOf('/', scope.indexOf('//') + 2);
	const proxyOriginSlash =
		slash === -1 ? `${scope}/` : scope.slice(0, slash + 1);
	let scriptJSON: ((this: object) => unknown) | undefined;

	/** whether a script of `ran` (the window it ran in) is the page's to hear of */
	const ownWindow = (ran: unknown): boolean => {
		if (ran === null || ran === undefined || ran === client.global) return true;
		try {
			const other = (ran as Record<string, unknown>)[client.names.client] as
				DocumentClient | undefined;
			return (
				!!other &&
				other.proxiedTop === client.proxiedTop &&
				other.originKey !== null &&
				other.originKey === client.originKey
			);
		} catch (error) {
			return false;
		}
	};
	/** the page's URL of a script, or null for a file that is not a page's */
	const scriptURL = (url: string): string | null => {
		if (url === '') return '';
		const real = timing.pageURL(url) as string;
		if (real === '') return null;
		// a file of the proxy's origin outside its scope is the host's
		if (real === url && url.startsWith(proxyOriginSlash)) return null;
		return real;
	};
	/**
	 * The `src` attribute the page wrote where the browser has `routed`:
	 * the one of an element of the document that has it, else (an
	 * element that is not in the document) the page's URL in full
	 */
	const writtenSource = (routed: string): string => {
		try {
			const elements = Reflect.apply(
				nativeQuery!,
				global.document,
				SRC_SELECTOR,
			) as ArrayLike<Element>;
			for (let i = 0; i < elements.length; i++) {
				const element = elements[i]!;
				if (Reflect.apply(nativeGetAttribute!, element, SRC_ARG) === routed) {
					const written = Reflect.apply(nativeGetAttribute!, element, [
						`${markerPrefix()}src`,
					]) as string | null;
					if (written !== null) return written;
					break;
				}
			}
		} catch (error) {
			// no document to look in
		}
		return timing.pageURL(routed) as string;
	};
	const view = (script: object): ScriptView => {
		let known = views.get(script);
		if (known) return known;
		known = { shown: true, anonymous: false, sourceURL: '', invoker: '' };
		try {
			const type = String(read(script, 'invokerType'));
			const file = type === 'classic-script' || type === 'module-script';
			const source = scriptURL(String(read(script, 'sourceURL')));
			const invoker = String(read(script, 'invoker'));
			known.shown =
				ownWindow(read(script, 'window')) && !(file && source === null);
			known.anonymous = source === null;
			known.sourceURL = source ?? '';
			if (file) known.invoker = scriptURL(invoker) ?? '';
			else {
				const element = BY_SOURCE.exec(invoker);
				known.invoker = element
					? `${element[1]}${writtenSource(element[2]!)}${element[3]}`
					: invoker;
			}
		} catch (error) {
			// not a script timing: the getters throw as natively
		}
		views.set(script, known);
		return known;
	};
	/**
	 * a script's sourceCharPosition, `position` the browser's: none for one
	 * the page does not hear the source of, and in a script file the
	 * service worker rewrote, where the map its rewrite carries puts it in
	 * the page's text (../../positionParts.ts)
	 */
	const charPosition = (script: object, position: unknown): unknown => {
		const shown = view(script);
		if (shown.anonymous) return -1;
		return typeof position === 'number' && position >= 0
			? ((placeOf(shown.sourceURL, position) ??
					markupPlace(shown.sourceURL, position, script))?.[0] ?? position)
			: position;
	};
	/**
	 * where position `at` of a script of the document's markup stands in
	 * its text (the browser names one by the document, Client.ts
	 * rewriteInlineScripts), where the inject kept the map of its rewrite
	 * (../../positionParts.ts keepCode). Its entry has no hash to find it
	 * by, as a frame has: it is the one whose output is long enough, and
	 * whose map puts `at` where an inline script's text has the function's
	 * name just before, else the only one long enough
	 */
	const markupPlace = (
		url: string,
		at: number,
		script: object,
	): Place | null => {
		if (!codes.size && !heldCodes.size) return null;
		const href = `${global.location.href}`;
		const hash = href.indexOf('#');
		const page = hash === -1 ? href : href.slice(0, hash);
		if (url !== timing.pageURL(page)) return null;
		const name = `${read(script, 'sourceFunctionName')}`;
		const texts: string[] = [];
		if (name) {
			const elements = Reflect.apply(
				nativeQuery!,
				global.document,
				INLINE_SCRIPTS_SELECTOR,
			) as ArrayLike<Element>;
			for (let i = 0; i < elements.length; i++)
				try {
					texts.push(Reflect.apply(nativeScriptText.get!, elements[i]!, EMPTY));
				} catch (error) {
					// not an HTML script
				}
		}
		const tail = `\n//# sourceURL=${page}`;
		let longCount = 0;
		let longMatch: Place | null = null;
		let namedCount = 0;
		let namedMatch: Place | null = null;
		const checkCode = (code: CodeMap): boolean => {
			const place = code[1].tail === tail && placeKept(code, at);
			if (!place) return false;
			longCount++;
			longMatch = place;
			if (name && place[0] >= name.length) {
				const start = place[0] - name.length;
				for (let i = 0; i < texts.length; i++)
					if (texts[i]!.startsWith(name, start)) {
						namedCount++;
						namedMatch = place;
						break;
					}
			}
			return namedCount > 1 || (!name && longCount > 1);
		};
		for (const code of codes.values()) if (checkCode(code)) return null;
		for (const code of heldCodes.values()) if (checkCode(code)) return null;
		return namedCount === 1 ? namedMatch : longCount === 1 ? longMatch : null;
	};
	const installScript = (prototype: object) => {
		for (let i = 0; i < SCRIPT_PROPS.length; i++) {
			const name = SCRIPT_PROPS[i]!;
			natives[name] = Reflect.getOwnPropertyDescriptor(prototype, name)?.get;
		}
		timing.hookGetter(prototype, 'sourceURL', (that, native) => {
			native();
			return view(that).sourceURL;
		});
		timing.hookGetter(prototype, 'invoker', (that, native) => {
			native();
			return view(that).invoker;
		});
		timing.hookGetter(prototype, 'sourceFunctionName', (that, native) => {
			const name = native();
			return view(that).anonymous ? '' : name;
		});
		timing.hookGetter(prototype, 'sourceCharPosition', (that, native) =>
			charPosition(that, native()),
		);
		scriptJSON = timing.hookJSON(prototype, (json, that) => {
			const shown = view(that);
			if ('sourceURL' in json) json.sourceURL = shown.sourceURL;
			if ('invoker' in json) json.invoker = shown.invoker;
			if (shown.anonymous && 'sourceFunctionName' in json)
				json.sourceFunctionName = '';
			if ('sourceCharPosition' in json)
				json.sourceCharPosition = charPosition(that, json.sourceCharPosition);
		});
	};
	let installed = false;
	/** the scripts of a frame the page sees: the browser's own list when all of it */
	const shownScripts = (frame: object, scripts: object[]): object[] => {
		const known = lists.get(frame);
		if (known) return known;
		let list = scripts;
		if (scripts.length) {
			if (!installed) {
				installed = true;
				installScript(Reflect.getPrototypeOf(scripts[0]!)!);
			}
			let filtered: object[] | undefined;
			for (let i = 0; i < scripts.length; i++) {
				const script = scripts[i]!;
				if (view(script).shown) {
					if (filtered) filtered[filtered.length] = script;
				} else if (!filtered) {
					filtered = new PageArray();
					for (let j = 0; j < i; j++) filtered[j] = scripts[j]!;
				}
			}
			if (filtered) {
				freeze(filtered);
				list = filtered;
			}
		}
		lists.set(frame, list);
		return list;
	};
	return timing.first((prototype) => {
		const nativeScripts = Reflect.getOwnPropertyDescriptor(
			prototype,
			'scripts',
		)?.get;
		if (!nativeScripts) return;
		timing.hookGetter(prototype, 'scripts', (that, native) =>
			shownScripts(that, native()),
		);
		timing.hookJSON(prototype, (json, that) => {
			if (!Array.isArray(json.scripts)) return;
			const shown = shownScripts(
				that,
				Reflect.apply(nativeScripts, that, EMPTY),
			);
			const list = new PageArray();
			for (let i = 0; i < shown.length; i++) {
				const script = shown[i]!;
				list[i] = scriptJSON
					? Reflect.apply(scriptJSON, script, EMPTY)
					: script;
			}
			json.scripts = list;
		});
	});
}
