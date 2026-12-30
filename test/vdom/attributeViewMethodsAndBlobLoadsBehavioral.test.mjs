import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('attributeViewMethods hides marker/hidden attributes and routes setNamedItem through element hooks', async () => {
	const { attributeViewMethods } = await load(
		'src/inject/dom/attributeViewMethods.ts',
	);
	class FakeAttr {
		constructor(name, ownerElement = null) {
			this.name = name;
			this.ownerElement = ownerElement;
		}
	}
	const owner = { id: 'el1' };
	const map = { name: 'live' };
	const emptyMap = { name: 'empty' };
	const nativeCalls = [];
	const hookedSets = [];
	const visibleAttr = new FakeAttr('href', owner);

	const methods = attributeViewMethods({
		isMarkerOn: (_el, n) => n === 's_o:href',
		isHiddenOn: (_el, n) => n === 'data-hidden',
		empty: () => emptyMap,
		attributeName: (_el, n) => String(n).toLowerCase(),
		Attr: FakeAttr,
		nativeNamedNodeMap: {
			item() {
				nativeCalls.push(['item', this]);
				return null;
			},
			getNamedItem(n) {
				nativeCalls.push(['getNamedItem', this, n]);
				return n === 'id' ? new FakeAttr('id', owner) : null;
			},
			getNamedItemNS(ns, local) {
				nativeCalls.push(['getNamedItemNS', this, ns, local]);
				return new FakeAttr(local, owner);
			},
			removeNamedItem(n) {
				nativeCalls.push(['removeNamedItem', this, n]);
				if (this === emptyMap) throw new Error('NotFoundError');
				return n;
			},
			removeNamedItemNS(ns, local) {
				nativeCalls.push(['removeNamedItemNS', this, ns, local]);
				if (this === emptyMap) throw new Error('NotFoundError');
				return local;
			},
			setNamedItem(a) {
				nativeCalls.push(['setNamedItem', this, a]);
				return a;
			},
			setNamedItemNS(a) {
				nativeCalls.push(['setNamedItemNS', this, a]);
				return a;
			},
		},
		setNamedItems: {
			setAttributeNode(a) {
				hookedSets.push(['setAttributeNode', a]);
				return a;
			},
			setAttributeNodeNS(a) {
				hookedSets.push(['setAttributeNodeNS', a]);
				return a;
			},
		},
	});

	const view = {
		map,
		owner,
		visible: () => [visibleAttr],
		named: (n) => (n === 'href' ? visibleAttr : undefined),
	};

	assert.equal(methods.item(view, [0], 'item'), visibleAttr);
	assert.equal(methods.item(view, [5], 'item'), null);
	assert.equal(methods.getNamedItem(view, ['s_o:href'], 'getNamedItem'), null);
	assert.equal(
		methods.getNamedItem(view, ['data-hidden'], 'getNamedItem'),
		null,
	);
	assert.equal(
		methods.getNamedItem(view, ['HREF'], 'getNamedItem'),
		visibleAttr,
	);
	assert.equal(
		methods.getNamedItemNS(view, [null, 's_o:href'], 'getNamedItemNS'),
		null,
	);
	assert.throws(
		() => methods.removeNamedItem(view, ['s_o:href'], 'removeNamedItem'),
		/NotFoundError/,
	);
	assert.equal(
		methods.removeNamedItem(view, ['title'], 'removeNamedItem'),
		'title',
	);

	const freshAttr = new FakeAttr('src', null);
	assert.equal(
		methods.setNamedItem(view, [freshAttr], 'setNamedItem'),
		freshAttr,
	);
	assert.equal(hookedSets.length, 1);

	const otherElAttr = new FakeAttr('src', { id: 'el2' });
	methods.setNamedItem(view, [otherElAttr], 'setNamedItem');
	assert.equal(hookedSets.length, 1);
	assert.equal(
		nativeCalls.some((c) => c[0] === 'setNamedItem'),
		true,
	);
});

test('blobLoads and opaqueCopies store and lookup entries via LazyMap/LazySet', async () => {
	const { blobLoads, opaqueCopies } = await load('src/inject/dom/blobLoads.ts');
	blobLoads.set('blob:https://proxy.test/1', 'https://origin.test/a.png');
	assert.equal(
		blobLoads.get('blob:https://proxy.test/1'),
		'https://origin.test/a.png',
	);
	opaqueCopies.add('blob:https://proxy.test/2');
	assert.equal(opaqueCopies.has('blob:https://proxy.test/2'), true);
	assert.equal(opaqueCopies.has('blob:https://proxy.test/3'), false);
});
