import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule(entryPoint, plugins = []) {
	const res = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
		plugins,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('animatedHref routes values on link vs non-link SVG animation targets', async () => {
	const { animatedHref } = await loadModule('src/inject/dom/animatedHref.ts', [
		{
			name: 'stub-route',
			setup(build) {
				build.onResolve({ filter: /routeURL$/ }, () => ({
					path: 'routeURL',
					namespace: 'stub',
				}));
				build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
					contents: 'export const routeBinary = (u) => "bin:" + u.url.href;',
					loader: 'js',
				}));
			},
		},
	]);

	const makeEl = (localName, initialAttrs, parentElement = null) => {
		const attrs = new Map(Object.entries(initialAttrs));
		const orig = new Map();
		return {
			localName,
			parentElement,
			getRootNode: () => ({}),
			hasAttribute: (k) => attrs.has(k),
			getAttribute: (k) => attrs.get(k) ?? null,
			setAttributeOG: (k, v) => orig.set(k, v),
			setAttribute: (k, v) => attrs.set(k, v),
			_attrs: attrs,
			_orig: orig,
		};
	};

	const animatedValues = new Map();
	const linkTarget = makeEl('a', {});
	const linkAnim = makeEl(
		'animate',
		{ from: 'https://example.com/a', values: '#skip;https://example.com/b' },
		linkTarget,
	);
	animatedHref(linkAnim, {
		moduleClient: { linkRoute: (u) => `link:${u.url.href}` },
		pageURL: (v) => ({ url: new URL(v) }),
		animatedValues,
		xlinkName: () => 'xlink:href',
		ANIMATED: ['from', 'to', 'values'],
	});
	assert.equal(linkAnim._attrs.get('from'), 'link:https://example.com/a');
	assert.equal(linkAnim._orig.get('from'), 'https://example.com/a');
	assert.equal(
		linkAnim._attrs.get('values'),
		'#skip;link:https://example.com/b',
	);
	assert.equal(
		animatedValues.get('link:https://example.com/b'),
		'https://example.com/b',
	);

	// Non-link target routes via routeBinary.
	const imgTarget = makeEl('image', {});
	const imgAnim = makeEl(
		'animate',
		{ to: 'https://cdn.example/pic.png' },
		imgTarget,
	);
	animatedHref(imgAnim, {
		moduleClient: { linkRoute: (u) => `link:${u.url.href}` },
		pageURL: (v) => ({ url: new URL(v) }),
		animatedValues,
		xlinkName: () => 'xlink:href',
		ANIMATED: ['from', 'to', 'values'],
	});
	assert.equal(imgAnim._attrs.get('to'), 'bin:https://cdn.example/pic.png');
});

test('attributeViewMethods hides markers, delegates hooked setNamedItem, and falls back for foreign Attr', async () => {
	const { attributeViewMethods } = await loadModule(
		'src/inject/dom/attributeViewMethods.ts',
	);
	class FakeAttr {
		constructor(name, ownerElement = null) {
			this.name = name;
			this.ownerElement = ownerElement;
		}
	}
	const owner = { id: 'owner' };
	const otherOwner = { id: 'other' };
	const map = { tag: 'real-map' };
	const emptyMap = { tag: 'empty-map' };
	const attrA = new FakeAttr('href', owner);
	const attrB = new FakeAttr('data-x', owner);
	const foreignAttr = new FakeAttr('title', otherOwner);
	const nativeCalls = [];
	const hookedCalls = [];

	const methods = attributeViewMethods({
		isMarkerOn: (_el, name) => name === 'data-stomp',
		isHiddenOn: (_el, name) => name === 'data-hidden',
		empty: () => emptyMap,
		attributeName: (_el, name) => name.toLowerCase(),
		Attr: FakeAttr,
		nativeNamedNodeMap: {
			item(i) {
				nativeCalls.push(['item', this, i]);
				return attrA;
			},
			getNamedItem(name) {
				nativeCalls.push(['getNamedItem', this, name]);
				return name === 'href' ? attrA : null;
			},
			removeNamedItem(name) {
				nativeCalls.push(['removeNamedItem', this, name]);
				return this === emptyMap ? 'not-found' : 'removed';
			},
			setNamedItem(attr) {
				nativeCalls.push(['setNamedItem', this, attr]);
				return 'native-set';
			},
		},
		setNamedItems: {
			setAttributeNode(attr) {
				hookedCalls.push([this, attr]);
				return 'hooked-set';
			},
		},
	});

	const view = {
		map,
		owner,
		visible: () => [attrA, attrB],
		named: (name) => (name === 'data-x' ? attrB : undefined),
	};

	assert.equal(methods.item(view, [1], 'item'), attrB);
	assert.equal(methods.item(view, [5], 'item'), null);
	assert.equal(
		methods.getNamedItem(view, ['data-stomp'], 'getNamedItem'),
		null,
	);
	assert.equal(
		methods.getNamedItem(view, ['data-hidden'], 'getNamedItem'),
		null,
	);
	assert.equal(methods.getNamedItem(view, ['DATA-X'], 'getNamedItem'), attrB);
	assert.equal(
		methods.removeNamedItem(view, ['data-stomp'], 'removeNamedItem'),
		'not-found',
	);
	assert.equal(
		methods.removeNamedItem(view, ['href'], 'removeNamedItem'),
		'removed',
	);
	assert.equal(
		methods.setNamedItem(view, [attrA], 'setNamedItem'),
		'hooked-set',
	);
	assert.equal(hookedCalls.length, 1);
	assert.equal(
		methods.setNamedItem(view, [foreignAttr], 'setNamedItem'),
		'native-set',
	);
	assert.equal(nativeCalls.at(-1)[0], 'setNamedItem');
});

test('stampHolders tracks held keys and reports othersHold across single, shared, and overflow lists', async () => {
	const { hold, othersHold } = await loadModule(
		'src/inject/dom/stampHolders.ts',
		[
			{
				name: 'stub-stamp-deps',
				setup(build) {
					build.onResolve({ filter: /ownCollections$/ }, () => ({
						path: 'ownCollections',
						namespace: 'stub-col',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-col' }, () => ({
						contents: 'export const LazyMap = Map; export const LazySet = Set;',
						loader: 'js',
					}));
					build.onResolve({ filter: /\/Client$/ }, () => ({
						path: 'Client',
						namespace: 'stub-client',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-client' }, () => ({
						contents: 'export const addDocumentOpenListener = () => {};',
						loader: 'js',
					}));
					build.onResolve({ filter: /snapshot$/ }, () => ({
						path: 'snapshot',
						namespace: 'stub-snap',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-snap' }, () => ({
						contents:
							'export const addEventListener = () => {}; export const Math = globalThis.Math;',
						loader: 'js',
					}));
				},
			},
		],
	);

	const data = new Map();
	const store = {
		storage: data,
		getItem(k) {
			return this.get(k) ?? null;
		},
		setItem(k, v) {
			this.set(k, v);
		},
		removeItem(k) {
			this.delete(k);
		},
	};

	assert.equal(othersHold(store, 'k1'), false);
	assert.equal(hold(store, 'k1'), true);
	assert.equal(othersHold(store, 'k1'), false);

	// Adding another realm id makes othersHold report true.
	data.set('$stomp$held:k1', `${data.get('$stomp$held:k1')} otherRealm`);
	assert.equal(othersHold(store, 'k1'), true);

	// Overflow wildcard '*' always reports othersHold === true.
	data.set('$stomp$held:k2', '*');
	assert.equal(othersHold(store, 'k2'), true);
});
