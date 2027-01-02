// The module graphs of a document no service worker controls (an
// about:blank frame or popup, an about:blank another page navigated a
// frame to), a deferred part. Natively such a document's module loads are
// the network's. Here they would reach the proxy origin's own server with a
// route it cannot answer, and a module copied to a blob: URL could not
// resolve the path-absolute routes its static imports carry. So the inject
// loads the graph itself: every module it imports, statically or with
// import(), is fetched through the proxy (loadFetch, as the load it is),
// and copied to a blob: URL whose static imports name their own copies.
// Each module of the realm is copied once, so it is one instance however
// it is imported, as natively one URL is one module.
//
// The routes a rewritten module's static imports carry (js:genericModule,
// a JSON module's binary, a CSS module's css) are found by their shape, and
// a bare specifier by `from` or `import` before it, resolved by the
// document's own import maps (whose targets the inject routed) with
// import.meta.resolve. The graph is fetched whole first, then copied from
// the leaves up. A cycle has no leaf (a blob's text is fixed when its URL
// is made): the rewriter's linker merges its modules into one module
// (rust/rwjs/src/link.rs), copied once, and each of them is copied as a
// module that exports what it did from that one. A cycle the linker
// declines keeps the absolute route in the import that closes it, and an
// import map the inject adds maps that route to the copy once it is made:
// Chrome and WebKit take an import map at any time, Firefox none once a
// module of the document loaded.
import type { RewriterLib } from '../../rewriterLight';
import { proxyBlobURL } from '../../routeURL';
import { BARE_SPECIFIER } from '../../scriptRoutes';
import { scopePrefix } from '../modules/Unroute';
import { LazyWeakMap } from '../ownCollections';
import { ask } from '../rewriter';
import type DocumentClient from './Client';
import { loadFetch } from './loadGrants';
import { nativeElement, nativeNode } from './modules/DOMHooks';
import { hiddenMutation } from './modules/MutationObserver';
import { sealerNatives } from './sealerNatives';

/** a module fetched: a script's text and the routes its imports name, by the literal that names each, or another module's bytes */
interface Fetched {
	text?: string;
	bytes?: Blob;
	imports: Map<string, string>;
}

const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const REGEX_ESCAPE_TEST_RE = /[.*+?^${}()|[\]\\]/;
const BARE = /(\b(?:from|import)\s*)(["'])([^"'\n]+)\2/g;
const JS_MIME_RE =
	/^\s*(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:jscript|livescript))\s*(?:;|$)/i;
const CSS_MIME_RE = /^\s*text\/css\s*(?:;|$)/i;
const JSON_MIME_RE =
	/^\s*(?:(?:application|text)\/json|[\w.+-]+\/[\w.+-]+\+json)\s*(?:;|$)/i;

const escaped = (text: string) =>
	REGEX_ESCAPE_TEST_RE.test(text)
		? text.replace(REGEX_ESCAPE_RE, '\\$&')
		: text;

function graph(client: DocumentClient) {
	// Derive origin from scopePrefix string directly (not `new URL(...).origin`)
	// because Firefox returns "null" for unpatched `file://` URLs.
	const base = scopePrefix(client);
	const origin = base.slice(0, -client.scope.length);
	const routePrefix = `${origin}${client.directory}`;
	// a static import's route as the rewriter writes it, path-absolute or
	// absolute, in its quotes
	const ROUTED = new RegExp(
		`(["'])((?:${escaped(origin)})?${escaped(client.directory)}(?:js:genericModule|binary|css)[;/][^"'\\\\\\s]*)\\1`,
		'g',
	);
	// (import() answers a promise of the document's realm: one that rejects
	// unhandled is reported there, as natively, not in the bundle's)
	const RealmPromise = (client.global as typeof globalThis).Promise;
	const fetched = new Map<string, Promise<Fetched>>();
	const copies = new Map<string, string>();
	/** the modules fetched, once each graph's fetch is through */
	const settled = new Map<string, Fetched>();
	const inline = new Map<number, [string, Element | null]>();
	let inlines = 0;
	const mint = (body: string | Blob, type: string) =>
		proxyBlobURL(
			Reflect.apply(sealerNatives!.createObjectURL, sealerNatives!.URL, [
				new sealerNatives!.Blob([body], { type }),
			]) as string,
		);
	const importIn = (url: string) =>
		client.importIn(url) ??
		// @ts-ignore
		import(/* webpackIgnore: true */ url);
	/** what a bare specifier resolves to by the document's import maps, or null */
	let resolver: Promise<(specifier: string) => string> | undefined;
	const resolve = async (specifier: string): Promise<string | null> => {
		resolver ??= importIn(
			mint('export default (s) => import.meta.resolve(s);', 'text/javascript'),
		).then((module) => (module as { default: (s: string) => string }).default);
		try {
			return (await resolver)(specifier);
		} catch (error) {
			// none: the import fails as natively
			return null;
		}
	};
	/** the routes `text`'s static imports name, in the text's order (the order the browser runs them in) */
	const importsOf = async (text: string): Promise<Map<string, string>> => {
		const found: [number, string, string | Promise<string | null>][] = [];
		ROUTED.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = ROUTED.exec(text)) !== null) {
			found.push([match.index, match[2], new URL(match[2], base).href]);
		}
		BARE.lastIndex = 0;
		while ((match = BARE.exec(text)) !== null) {
			if (BARE_SPECIFIER.test(match[3])) {
				found.push([match.index, match[3], resolve(match[3])]);
			}
		}
		if (found.length > 1) {
			let sorted = true;
			let prev = found[0][0];
			for (let i = 1; i < found.length; i++) {
				const cur = found[i][0];
				if (cur < prev) {
					sorted = false;
					break;
				}
				prev = cur;
			}
			if (!sorted) found.sort((a, b) => a[0] - b[0]);
		}
		const imports = new Map<string, string>();
		for (const [, literal, route] of found) {
			const url = await route;
			if (!imports.has(literal) && url?.startsWith(routePrefix))
				imports.set(literal, url);
		}
		return imports;
	};
	/** the module at the absolute route `url`, fetched once */
	const fetchOne = (url: string): Promise<Fetched> => {
		let made = fetched.get(url);
		if (!made) {
			const schemeEnd = url.indexOf('://');
			const pathStart = schemeEnd >= 0 ? url.indexOf('/', schemeEnd + 3) : -1;
			const kindStart = pathStart >= 0 ? pathStart + client.directory.length : -1;
			let kind: string;
			let script: boolean;
			if (
				kindStart >= 0 &&
				url.indexOf('?', pathStart) === -1 &&
				url.indexOf('#', pathStart) === -1 &&
				url.indexOf('/.', pathStart) === -1
			) {
				script = url.startsWith('js:', kindStart);
				kind = script ? 'js:' : url.slice(kindStart);
			} else {
				kind = new URL(url).pathname.slice(client.directory.length);
				script = kind.startsWith('js:');
			}
			made = loadFetch(client, url, script ? 'script cors' : 'copy', {
				credentials: 'same-origin',
			}).then(async (response) => {
				// (a module of another type than its import names fails, as
				// natively: the browser checks a script's, a JSON module's and a
				// CSS module's MIME type)
				if (
					!response.ok ||
					!(
						script
							? JS_MIME_RE
							: kind.startsWith('css')
								? CSS_MIME_RE
								: JSON_MIME_RE
					).test(response.headers.get('content-type') ?? '')
				)
					throw new TypeError(`${response.status}`);
				if (!script)
					return { bytes: await response.blob(), imports: new Map() };
				const text = await response.text();
				return { text, imports: await importsOf(text) };
			});
			fetched.set(url, made);
		}
		return made;
	};
	/** every module `imports` leads to, fetched (throws when one fails) */
	const fetchAll = async (imports: Map<string, string>) => {
		const seen = new Set<string>();
		let urls: string[] = [];
		for (const url of imports.values()) {
			if (!seen.has(url)) {
				seen.add(url);
				urls.push(url);
			}
		}
		while (urls.length) {
			const next: string[] = [];
			const modules = await Promise.all(urls.map(fetchOne));
			for (let at = 0; at < urls.length; at++) {
				const mod = modules[at];
				settled.set(urls[at], mod);
				for (const imp of mod.imports.values())
					if (!seen.has(imp)) {
						seen.add(imp);
						next.push(imp);
					}
			}
			urls = next;
		}
	};
	/** `text` with each import naming what `copy` makes of its route, made in the text's order */
	const withCopies = (
		text: string,
		imports: Map<string, string>,
		copy: (url: string) => string,
	): string => {
		if (!imports.size) return text;
		const named = new Map<string, string>();
		for (const [literal, url] of imports) named.set(literal, copy(url));
		return text
			.replace(
				ROUTED,
				(_, quote, route) => `${quote}${named.get(route)}${quote}`,
			)
			.replace(BARE, (match, lead, quote, specifier) =>
				named.has(specifier)
					? `${lead}${quote}${named.get(specifier)}${quote}`
					: match,
			);
	};
	/** the import cycles not copied yet, by each of their modules, each in the order the walk from its first reaches them */
	const cycles = new Map<string, string[]>();
	/** find the cycles the modules at `roots` lead to (Tarjan's strongly connected components) */
	const findCycles = (roots: Iterable<string>) => {
		const order = new Map<string, number>();
		const low = new Map<string, number>();
		const stack: string[] = [];
		const onStack = new Set<string>();
		const open = (url: string) =>
			!copies.has(url) && settled.get(url)?.text !== undefined;
		const strong = (url: string) => {
			const { imports } = settled.get(url)!;
			low.set(url, order.size);
			order.set(url, order.size);
			stack.push(url);
			onStack.add(url);
			for (const next of imports.values())
				if (open(next)) {
					if (!order.has(next)) strong(next);
					if (onStack.has(next))
						low.set(url, Math.min(low.get(url)!, low.get(next)!));
				}
			if (low.get(url) === order.get(url)) {
				const cycle = stack.splice(stack.indexOf(url));
				for (let i = 0; i < cycle.length; i++) onStack.delete(cycle[i]);
				let isCycle = cycle.length > 1;
				if (!isCycle) {
					for (const next of imports.values()) {
						if (next === url) {
							isCycle = true;
							break;
						}
					}
				}
				if (isCycle) for (const member of cycle) cycles.set(member, cycle);
			}
		};
		for (const url of roots) if (open(url) && !order.has(url)) strong(url);
	};
	/**
	 * Copy the cycle `members` as one module (rust/rwjs/src/link.rs), and
	 * each member as a module that exports what it did from that one: false
	 * when they do not link, and the caller closes the cycle by an import map
	 */
	const linkCycle = (
		members: string[],
		visiting: Set<string>,
		closing: Set<string>,
	): boolean => {
		for (const member of members) cycles.delete(member);
		// (a NUL parts the modules the linker is handed; an import naming
		// U+0001 and an index names one of them, and the rewrite's kept text
		// has U+0001 in a comment, which the linker leaves alone)
		if (members.some((url) => settled.get(url)!.text!.includes('\0')))
			return false;
		const texts = members.map((url) => {
			const { text, imports } = settled.get(url)!;
			return withCopies(text!, imports, (next) => {
				const at = members.indexOf(next);
				return at < 0 ? copyOf(next, visiting, closing) : `\x01${at}`;
			});
		});
		// (the linker logs nothing for settle() to replay)
		let joined = texts.length ? texts[0] : '';
		for (let i = 1; i < texts.length; i++) joined += `\0${texts[i]}`;
		const [, answer] = ask((lib) =>
			(lib as RewriterLib & { link?(modules: string): string | null }).link?.(
				joined,
			),
		);
		const parts = typeof answer === 'string' ? answer.split('\0') : [];
		if (parts.length !== members.length + 1) return false;
		const merged = mint(parts[0], 'text/javascript');
		for (let at = 0; at < members.length; at++) {
			const part = parts[at + 1];
			let idx = part.indexOf('\x01');
			let replaced = part;
			if (idx !== -1) {
				let out = '';
				let last = 0;
				while (idx !== -1) {
					out += part.slice(last, idx) + merged;
					last = idx + 1;
					idx = part.indexOf('\x01', last);
				}
				replaced = out + part.slice(last);
			}
			copies.set(members[at], mint(replaced, 'text/javascript'));
		}
		return true;
	};
	/** the copy of the fetched module at `url`, made once its imports' are */
	const copyOf = (
		url: string,
		visiting: Set<string>,
		closing: Set<string>,
	): string => {
		let copy = copies.get(url);
		if (copy) return copy;
		// (fetched whole before any copy: each is settled)
		const module = settled.get(url)!;
		const cycle = cycles.get(url);
		if (cycle && linkCycle(cycle, visiting, closing)) return copies.get(url)!;
		if (module.text === undefined)
			copy = mint(module.bytes!, module.bytes!.type);
		else {
			visiting.add(url);
			copy = mint(
				withCopies(module.text, module.imports, (next) => {
					if (!visiting.has(next)) return copyOf(next, visiting, closing);
					closing.add(next);
					return next;
				}),
				'text/javascript',
			);
			visiting.delete(url);
		}
		copies.set(url, copy);
		return copy;
	};
	/** the copy of a module whose text and imports are these, made once every module it leads to is fetched */
	const copyGraph = async (
		text: string | null,
		imports: Map<string, string>,
		url = '',
	): Promise<string> => {
		await fetchAll(imports);
		findCycles(imports.values());
		const closing = new Set<string>();
		const copy =
			text === null
				? copyOf(url, new Set(), closing)
				: mint(
						withCopies(text, imports, (next) =>
							copyOf(next, new Set(), closing),
						),
						'text/javascript',
					);
		if (closing.size) {
			// a route that closes a cycle names its copy by an import map
			const doc = client.global.document;
			const map = doc.createElement('script');
			nativeElement.setAttribute.call(map, 'type', 'importmap');
			const imports: Record<string, string | undefined> = {};
			for (const route of closing) imports[route] = copies.get(route);
			Reflect.getOwnPropertyDescriptor(nativeNode, 'textContent')!.set!.call(
				map,
				JSON.stringify({ imports }),
			);
			hiddenMutation(() => {
				nativeNode.appendChild.call(doc.documentElement!, map);
				nativeNode.removeChild.call(doc.documentElement!, map);
			});
		}
		return copy;
	};
	/** the copy of the module at the absolute route `url` and of everything it imports */
	const load = async (url: string): Promise<string> => {
		const copy = copies.get(url);
		if (copy) return copy;
		const initial = new Map<string, string>();
		initial.set('', url);
		return copyGraph(null, initial, url);
	};
	return {
		load,
		/** import `specifier` (a route, or a bare one the import maps resolve) in the document; anything else as `native` imports it */
		import: (
			specifier: string,
			native: () => Promise<unknown> | null,
		): Promise<unknown> =>
			new RealmPromise((done, fail) =>
				(async () => {
					const route = BARE_SPECIFIER.test(specifier)
						? await resolve(specifier)
						: new URL(specifier, base).href;
					return route?.startsWith(routePrefix)
						? importIn(await load(route))
						: // @ts-ignore
							(native() ?? import(/* webpackIgnore: true */ specifier));
				})().then(done, fail),
			),
		/** what an inline module's rewritten `text` in `script` (null: markup's, found by the stub) runs instead: a stub that runs it once its imports are copied */
		inline: (text: string, script: Element | null): string => {
			inline.set(++inlines, [text, script]);
			return `await ${client.names.client}.runModule(${inlines});`;
		},
		run: async (token: number) => {
			const entry = inline.get(token);
			if (!entry) return;
			inline.delete(token);
			const [text, script] = entry;
			let copy: string;
			try {
				copy = await copyGraph(text, await importsOf(text));
			} catch (error) {
				// an import that does not load: the script fires error, as
				// natively, and runs nothing
				let target: Element | null = script;
				if (!target) {
					const stub = `.runModule(${token});`;
					const textGet = Reflect.getOwnPropertyDescriptor(
						nativeNode,
						'textContent',
					)!.get!;
					const scripts = client.global.document.getElementsByTagName('script');
					for (let i = 0; i < scripts.length; i++) {
						const element = scripts[i];
						if (textGet.call(element)?.includes(stub)) {
							target = element;
							break;
						}
					}
				}
				if (target)
					nativeNode.dispatchEvent.call(
						target,
						new (client.global as typeof globalThis).Event('error'),
					);
				return;
			}
			await importIn(copy);
		},
	};
}

const graphs = new LazyWeakMap<DocumentClient, ReturnType<typeof graph>>();

/** the module graphs of `client`'s document */
export function moduleGraph(client: DocumentClient) {
	let made = graphs.get(client);
	if (!made) graphs.set(client, (made = graph(client)));
	return made;
}

export type ModuleGraph = ReturnType<typeof graph>;
