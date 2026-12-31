import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFragmentModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as FragmentModule } from './src/inject/dom/modules/Fragment.ts';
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
				name: 'fragment-stubs',
				setup(build) {
					const stubs = [
						[/routeURL$/, 'routeURL'],
						[/StompURL$/, 'StompURL'],
						[/inject\/Module$/, 'Module'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/fragmentLinks$/, 'fragmentLinks'],
						[/links$/, 'links'],
						[/History$/, 'History'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							routeURL: `
								export function openFragment(_codec, frag) {
									return frag.startsWith('S:') ? frag.slice(2) : frag;
								}
								export function sealedFragmentText(_codec, frag) {
									return frag.startsWith('S:') ? frag.slice(2) : null;
								}
							`,
							StompURL: `
								export function sealFragmentText(_codec, frag) {
									return frag.startsWith('S:') ? frag : 'S:' + frag;
								}
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							deferred: `export function deferred() { throw new Error('unused'); }`,
							fragmentLinks: `export const unused = 0;`,
							links: `
								export const SAME_FRAME = ['', '_self'];
								export function baseTarget() { return ''; }
								export function clickedLink() { return null; }
							`,
							History: `export default class HistoryModule {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod.FragmentModule;
}

function makeEnv(initialHref, navType = 'navigate') {
	let currentHref = initialHref;
	const historyCalls = [];
	const replaces = [];
	const scrolls = [];
	const winListeners = new Map();
	const navListeners = new Map();

	class FakeEventTarget {
		addEventListener(type, fn, opts) {
			const map = this === navigation ? navListeners : winListeners;
			let list = map.get(type);
			if (!list) map.set(type, (list = []));
			list.push({ fn, capture: opts === true || Boolean(opts?.capture) });
		}
	}
	class FakeHistory {
		get state() {
			return { k: 1 };
		}
		replaceState(state, title, url) {
			historyCalls.push(url);
			currentHref = url;
			// Fire popstate synchronously to verify quiet suppression
			for (const entry of winListeners.get('popstate') ?? []) {
				entry.fn({
					stopImmediatePropagation() {
						this.stopped = true;
					},
				});
			}
		}
	}
	const navigation = new FakeEventTarget();
	navigation.updateCurrentEntry = () => {};
	Object.defineProperty(Object.getPrototypeOf(navigation), 'currentEntry', {
		get: () => null,
		configurable: true,
	});
	const location = {
		get href() {
			return currentHref;
		},
		replace(url) {
			replaces.push(url);
			currentHref = url;
		},
	};
	const global = {
		location,
		History: FakeHistory,
		history: new FakeHistory(),
		Document: { prototype: { getElementById: () => null } },
		Element: {
			prototype: { getAttribute: () => null, setAttribute: () => {} },
		},
		EventTarget: FakeEventTarget,
		MessageChannel,
		navigation,
		document: {},
		scrollX: 10,
		scrollY: 20,
		scrollTo(x, y) {
			scrolls.push([x, y]);
		},
		performance: {
			getEntriesByType: () => [{ type: navType }],
		},
		addEventListener(type, fn, opts) {
			let list = winListeners.get(type);
			if (!list) winListeners.set(type, (list = []));
			list.push({ fn, capture: opts === true || Boolean(opts?.capture) });
		},
	};
	const client = {
		global,
		codec: {},
		hasFrameNamed: () => false,
		getModule: () => undefined,
	};
	return {
		client,
		historyCalls,
		replaces,
		scrolls,
		getHref: () => currentHref,
		fireWin: (type, ev = {}) => {
			for (const { fn } of [...(winListeners.get(type) ?? [])]) {
				fn(ev);
				if (ev.stopped) break;
			}
		},
	};
}

test('FragmentModule.live unseals same-document fragments and leaves other documents untouched', async () => {
	const FragmentModule = await loadFragmentModule();
	const env = makeEnv('https://proxy.example/r/page#S:sec');
	const mod = new FragmentModule(env.client);
	mod.apply();

	// No fragment -> unchanged
	assert.equal(
		mod.live('https://proxy.example/r/page'),
		'https://proxy.example/r/page',
	);
	// Different document base -> unchanged
	assert.equal(
		mod.live('https://proxy.example/r/other#S:sec'),
		'https://proxy.example/r/other#S:sec',
	);
	assert.equal(env.historyCalls.length, 0);

	// Same document with sealed fragment -> unseals current entry quietly and returns live URL
	assert.equal(
		mod.live('https://proxy.example/r/page#S:next'),
		'https://proxy.example/r/page#next',
	);
	assert.deepEqual(env.historyCalls, ['https://proxy.example/r/page#sec']);
});

test('FragmentModule applies sealed fragment on DOMContentLoaded and seals unsealed fragment', async () => {
	const FragmentModule = await loadFragmentModule();
	const env = makeEnv('https://proxy.example/r/page#raw-sec', 'reload');
	const mod = new FragmentModule(env.client);
	mod.apply();

	// On DOMContentLoaded, unsealed fragment is sealed, then applied via location.replace, then re-sealed
	env.fireWin('DOMContentLoaded');
	assert.deepEqual(env.historyCalls, [
		'https://proxy.example/r/page#S:raw-sec',
		'https://proxy.example/r/page#raw-sec',
		'https://proxy.example/r/page#S:raw-sec',
	]);
	assert.deepEqual(env.replaces, ['https://proxy.example/r/page#raw-sec']);
	// Reload preserves scroll position
	assert.deepEqual(env.scrolls, [[10, 20]]);
	assert.equal(env.getHref(), 'https://proxy.example/r/page#S:raw-sec');
});
