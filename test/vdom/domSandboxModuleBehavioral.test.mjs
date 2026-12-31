import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSandboxWithHooks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as SandboxModule } from './src/inject/dom/modules/Sandbox.ts';
				export { setDeferredImpl } from './src/inject/dom/deferred';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'sandbox-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/links$/, 'links'],
						[/pool$/, 'pool'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export function unrouteURL(_c, u) { return u; }`,
							nativeErrors: `
								export function failsToParse(_c, u) {
									try { new URL(u, 'https://a.example/'); return false; }
									catch { return true; }
								}
							`,
							ownCollections: `export class OwnWeakMap extends WeakMap {}`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							deferred: `
								let impl = () => { throw new Error('missing deferred'); };
								export function setDeferredImpl(fn) { impl = fn; }
								export function deferred(name) { return impl(name); }
							`,
							links: `
								export function baseTarget() { return ''; }
								export function clickedLink(_g, ev) { return ev._link || null; }
							`,
							pool: `export const Pool = { AcceptAcross: 0 };`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

function makeHarness({ sandboxedOpaque = false, sandboxFlags = null } = {}) {
	const listeners = [];
	let cookieVal = 'k=v';
	let openCalls = 0;
	let submitCalls = 0;

	class FakeDocument {}
	Object.defineProperty(FakeDocument.prototype, 'cookie', {
		configurable: true,
		enumerable: true,
		get() {
			return cookieVal;
		},
		set(v) {
			cookieVal = v;
		},
	});
	class FakeIDBFactory {
		open(name) {
			openCalls++;
			return 'opened:' + name;
		}
		deleteDatabase(name) {
			return 'deleted:' + name;
		}
		async databases() {
			return ['db1'];
		}
	}
	class FakeHTMLFormElement {
		constructor(attrs = {}) {
			this._attrs = attrs;
		}
		getAttribute(k) {
			return this._attrs[k] ?? null;
		}
		submit() {
			submitCalls++;
			return 'native-submit';
		}
		requestSubmit(submitter) {
			const ev = {
				defaultPrevented: false,
				target: this,
				submitter: submitter ?? null,
				isTrusted: true,
				preventDefault() {
					this.defaultPrevented = true;
				},
			};
			for (const l of listeners) if (l.type === 'submit') l.fn(ev);
		}
	}

	const doc = new FakeDocument();
	const idb = new FakeIDBFactory();
	const g = {
		Promise,
		Document: FakeDocument,
		document: doc,
		IDBFactory: FakeIDBFactory,
		indexedDB: idb,
		HTMLFormElement: FakeHTMLFormElement,
		length: 0,
		location: {
			href: 'https://a.example/page',
			assign() {},
		},
		queueMicrotask,
		addEventListener(type, fn, capture) {
			listeners.push({ type, fn, capture: !!capture });
		},
	};
	Object.defineProperties(g, {
		localStorage: {
			configurable: true,
			enumerable: true,
			get() {
				return 'ls';
			},
		},
		sessionStorage: {
			configurable: true,
			enumerable: true,
			get() {
				return 'ss';
			},
		},
		caches: {
			configurable: true,
			enumerable: true,
			get() {
				return 'caches';
			},
		},
		name: {
			configurable: true,
			enumerable: true,
			get() {
				return this._name ?? '';
			},
		},
	});

	const navCalls = [];
	const jsCalls = [];
	const client = {
		global: g,
		proxiedTop: g,
		baseHref: 'https://a.example/page',
		sandboxedOpaque,
		sandboxFlags,
		names: { client: '__client' },
		tabPopups: [],
		pool: {},
		mayNavigate: () => false,
		unclaimedWindow: () => false,
		jsStarts: (target, url) => jsCalls.push([target, url]),
		navigateWindow: (target, url, member) => {
			navCalls.push([target, url, member]);
			return true;
		},
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			return null;
		},
	};

	return {
		g,
		doc,
		idb,
		client,
		listeners,
		navCalls,
		jsCalls,
		FakeHTMLFormElement,
		getOpenCalls: () => openCalls,
		getSubmitCalls: () => submitCalls,
	};
}

test('SandboxModule blocks opaque storage and IndexedDB calls while allowing non-opaque access', async () => {
	const { SandboxModule, setDeferredImpl } = await loadSandboxWithHooks();
	const h = makeHarness({ sandboxedOpaque: true });
	setDeferredImpl((name) => {
		if (name === 'opaqueRefusal') {
			return (_g, prop, set) =>
				Object.assign(new Error(`opaque:${prop}:${set ? 'set' : 'get'}`), {
					name: 'SecurityError',
				});
		}
		throw new Error('unexpected deferred: ' + name);
	});
	new SandboxModule(h.client).apply();

	assert.throws(() => h.g.localStorage, {
		name: 'SecurityError',
		message: 'opaque:localStorage:get',
	});
	assert.throws(() => h.g.sessionStorage, {
		name: 'SecurityError',
		message: 'opaque:sessionStorage:get',
	});
	assert.throws(() => h.g.caches, {
		name: 'SecurityError',
		message: 'opaque:caches:get',
	});
	assert.throws(() => h.doc.cookie, {
		name: 'SecurityError',
		message: 'opaque:cookie:get',
	});
	assert.throws(
		() => {
			h.doc.cookie = 'a=b';
		},
		{ name: 'SecurityError', message: 'opaque:cookie:set' },
	);
	assert.throws(() => h.idb.open('x'), {
		name: 'SecurityError',
		message: 'opaque:open:get',
	});
	assert.throws(() => h.idb.deleteDatabase('x'), {
		name: 'SecurityError',
		message: 'opaque:deleteDatabase:get',
	});
	await assert.rejects(() => h.idb.databases(), {
		name: 'SecurityError',
		message: 'opaque:databases:get',
	});
	assert.equal(h.getOpenCalls(), 0);

	// Flipping sandboxedOpaque off restores native access
	h.client.sandboxedOpaque = false;
	assert.equal(h.g.localStorage, 'ls');
	assert.equal(h.doc.cookie, 'k=v');
	assert.equal(h.idb.open('x'), 'opened:x');
	assert.equal(h.getOpenCalls(), 1);
	assert.deepEqual(await h.idb.databases(), ['db1']);
});

test('SandboxModule handles namedWindow, gateLocation, and aimed link/form navigation', async () => {
	const { SandboxModule, setDeferredImpl } = await loadSandboxWithHooks();
	const h = makeHarness({ sandboxedOpaque: false, sandboxFlags: null });

	h.g._name = 'self-frame';
	const sibling = { length: 0, _name: 'target-pane' };
	const otherLoc = {
		href: 'https://other.example/start',
		assign(u) {
			return 'native-assign:' + u;
		},
		replace(u) {
			return 'native-replace:' + u;
		},
		reload() {
			return 'native-reload';
		},
	};
	sibling.location = otherLoc;
	const popup = { closed: false, _name: 'my-popup' };
	const topWin = { length: 2, 0: h.g, 1: sibling, _name: 'top-win' };
	topWin.__client = { tabPopups: [new WeakRef(popup)] };
	h.client.proxiedTop = topWin;

	const deferredCalls = [];
	setDeferredImpl((name) => {
		if (name === 'navigationRefused') {
			return (_c, member, call, dest) =>
				Object.assign(new Error(`refused:${member}:${call}:${dest.href}`), {
					name: 'SecurityError',
				});
		}
		if (name === 'linkAimed') {
			return (_c, ev, _link, aim) => {
				deferredCalls.push(['linkAimed', aim]);
				ev.preventDefault();
			};
		}
		if (name === 'submitAimed') {
			return (_c, _form, _sub, kw, user) => {
				deferredCalls.push(['submitAimed', kw, user]);
				return true;
			};
		}
		throw new Error('unexpected deferred: ' + name);
	});

	new SandboxModule(h.client).apply();

	// namedWindow finds sibling frame, ignores _blank, finds popup only when requested
	assert.equal(h.client.namedWindow('target-pane'), sibling);
	assert.equal(h.client.namedWindow('_blank'), null);
	assert.equal(h.client.namedWindow('my-popup', false), null);
	assert.equal(h.client.namedWindow('my-popup', true), popup);

	// gateLocation delegates assign/href to navigateWindow and refuses reload when sandboxed
	const gated = h.client.gateLocation(otherLoc, { ...otherLoc }, sibling);
	assert.equal(gated.assign('https://next.example/'), undefined);
	assert.deepEqual(h.navCalls, [[sibling, 'https://next.example/', 'assign']]);
	assert.deepEqual(h.jsCalls, [[sibling, 'https://next.example/']]);

	h.client.sandboxFlags = 0;
	assert.throws(() => gated.reload(), {
		name: 'SecurityError',
		message: 'refused:reload:true:https://other.example/start',
	});
	h.client.sandboxFlags = null;

	// click on _top link delegates to linkAimed
	const click = h.listeners.find((l) => l.type === 'click' && !l.capture);
	const clickEv = {
		defaultPrevented: false,
		button: 0,
		ctrlKey: false,
		metaKey: false,
		shiftKey: false,
		_link: { getAttribute: (k) => (k === 'target' ? '_top' : null) },
		preventDefault() {
			this.defaultPrevented = true;
		},
	};
	click.fn(clickEv);
	assert.equal(clickEv.defaultPrevented, true);
	assert.deepEqual(deferredCalls[0], ['linkAimed', '_top']);

	// requestSubmit() marks user=false while submit() bypasses nativeSubmit
	const form = new h.FakeHTMLFormElement({ target: '_parent' });
	form.requestSubmit();
	assert.deepEqual(deferredCalls[1], ['submitAimed', '_parent', false]);
	form.submit();
	assert.deepEqual(deferredCalls[2], ['submitAimed', '_parent', false]);
	assert.equal(h.getSubmitCalls(), 0);
});
