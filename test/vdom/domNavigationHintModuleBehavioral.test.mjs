import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadNavigationHintModule(fakeGlobals) {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as NavigationHintModule } from './src/inject/dom/modules/NavigationHint.ts';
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
				name: 'nav-hint-stubs',
				setup(build) {
					const stubs = [
						[/transport\/messages$/, 'messages'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/activation$/, 'activation'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/freshContext$/, 'freshContext'],
						[/links$/, 'links'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							messages: `export const NAVIGATION_HINT = 'navHint';`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export function unrouteURL(_c, u) { return u; }`,
							activation: `export function activationState() { return 1; }`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							deferred: `
								export function deferred(name) {
									if (name === 'openerFacts') return () => ({ sameOrigin: true });
									throw new Error('unexpected deferred: ' + name);
								}
							`,
							freshContext: `export function destinationURL(d) { return d.url; }`,
							links: `export function clickedLink(_g, ev) { return ev._link ?? null; }`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const saved = new Map();
	for (const [k, v] of Object.entries(fakeGlobals)) {
		saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
		Object.defineProperty(globalThis, k, {
			value: v,
			configurable: true,
			writable: true,
		});
	}
	try {
		const mod = await import(
			`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
		);
		return mod.NavigationHintModule;
	} finally {
		for (const [k, desc] of saved) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	}
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('NavigationHintModule sends hints, judges frame-src refusals, and respects pre-judged URLs', async () => {
	const fakeWin = {};
	Object.defineProperty(fakeWin, 'opener', {
		configurable: true,
		get: () => null,
	});
	const NavigationHintModule = await loadNavigationHintModule({
		window: fakeWin,
	});

	const posted = [];
	const locCalls = [];
	const winListeners = new Map();
	class FakeHTMLFormElement {}
	class FakeEvent {
		preventDefault() {}
	}
	const parentClient = {
		loadRefusal: (_dir, url) =>
			url.hostname === 'blocked.example'
				? 'https://blocked.refused.invalid/'
				: null,
		hopPolicies: () => ['p1'],
		requiredCSP: () => null,
	};
	const global = {
		opener: null,
		top: null,
		Event: FakeEvent,
		HTMLFormElement: FakeHTMLFormElement,
		location: {
			assign: (u) => locCalls.push(['assign', u]),
			replace: (u) => locCalls.push(['replace', u]),
		},
		addEventListener: (type, fn, capture) => {
			if (capture) winListeners.set(type, fn);
		},
	};
	const client = {
		global,
		names: { client: '__stomp' },
		directory: '/stomp/tab/',
		url: { url: new URL('https://a.example/page') },
		nestedRoute: 'n1',
		sites: null,
		initiatorActivation: { url: 'https://b.example/go', active: false },
		routedClient() {
			return client;
		},
		parentClient: () => parentClient,
		ancestorOrigins: () => ['https://a.example'],
		nativeFrameElement: () => null,
		postToWorker: (msg) => posted.push(msg.navHint),
		getModule: () => proxyModule,
	};

	const mod = new NavigationHintModule(client);
	mod.apply();

	// initiatorActivation overrides activationState for exact URL match
	mod.hint('https://b.example/go', 'camera', undefined, ['_blank', false]);
	assert.equal(posted.length, 1);
	assert.equal(posted[0].activated, false);
	assert.equal(posted[0].allow, 'camera');
	assert.equal(posted[0].opens, true);
	assert.deepEqual(posted[0].coop, { sameOrigin: true });

	// judgeFrame cancels and redirects on refusal
	let prevented = 0;
	let stopped = 0;
	const refused = mod.judgeFrame(
		{
			cancelable: true,
			navigationType: 'replace',
			preventDefault: () => prevented++,
			stopImmediatePropagation: () => stopped++,
		},
		'https://blocked.example/x',
	);
	assert.equal(refused, true);
	assert.equal(prevented, 1);
	assert.equal(stopped, 1);
	assert.deepEqual(locCalls, [['replace', 'https://blocked.refused.invalid/']]);

	// Pre-judged URL (fragment-stripped) bypasses loadRefusal and clears mod.judged
	mod.judged = 'https://blocked.example/ok';
	const allowed = mod.judgeFrame(
		{ cancelable: true, navigationType: 'push' },
		'https://blocked.example/ok#frag',
	);
	assert.equal(allowed, false);
	assert.equal(mod.judged, null);
	assert.equal(posted.at(-1).csp.parent, true);

	// traverse navigation returns null without refusing
	assert.equal(
		mod.judgeFrame(
			{ cancelable: true, navigationType: 'traverse' },
			'https://blocked.example/x',
		),
		null,
	);

	// Link click sends hint with target and modifier
	winListeners.get('click')({
		type: 'click',
		ctrlKey: true,
		_link: {
			href: 'https://c.example/next',
			getAttribute: (n) => (n === 'target' ? '_self' : null),
		},
	});
	assert.equal(posted.at(-1).url, 'https://c.example/next');
	assert.equal(posted.at(-1).opens, true);
});
