import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-attrview-adreplace-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export { attributeViewMethods } from ${JSON.stringify(join(rootDir, 'src/inject/dom/attributeViewMethods.ts'))};
export { matchIabSlot } from ${JSON.stringify(join(rootDir, 'src/inject/dom/adReplace.ts'))};
`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('attributeViewMethods masks markers/hidden attrs, falls back on named(), and delegates owned setNamedItem', async () => {
	const { attributeViewMethods } = await loadModules();

	class FakeAttr {
		constructor(name, ownerElement = null) {
			this.name = name;
			this.ownerElement = ownerElement;
		}
	}

	const owner = { id: 'el' };
	const otherOwner = { id: 'other' };
	const emptyMap = { kind: 'empty' };
	const nativeMap = { kind: 'native' };
	const calls = [];

	const methods = attributeViewMethods({
		isMarkerOn: (_el, name) => name === 'data-stomp-mark',
		isHiddenOn: (_el, name) => name === 'type',
		empty: () => emptyMap,
		attributeName: (_el, name) => name.toLowerCase(),
		Attr: FakeAttr,
		nativeNamedNodeMap: {
			item(i) {
				calls.push(['native.item', this.kind, i]);
				return 'native-item';
			},
			getNamedItem(name) {
				calls.push(['native.getNamedItem', this.kind, name]);
				return name === 'id' ? { name: 'id' } : null;
			},
			getNamedItemNS(ns, local) {
				calls.push(['native.getNamedItemNS', this.kind, ns, local]);
				return { ns, local };
			},
			removeNamedItem(name) {
				calls.push(['native.removeNamedItem', this.kind, name]);
				return this.kind === 'empty' ? 'NotFound' : `removed:${name}`;
			},
			removeNamedItemNS(ns, local) {
				calls.push(['native.removeNamedItemNS', this.kind, ns, local]);
				return this.kind === 'empty' ? 'NotFound' : `removedNS:${ns}:${local}`;
			},
			setNamedItem(attr) {
				calls.push(['native.setNamedItem', this.kind, attr?.name]);
				return 'native-set';
			},
			setNamedItemNS(attr) {
				calls.push(['native.setNamedItemNS', this.kind, attr?.name]);
				return 'native-setNS';
			},
		},
		setNamedItems: {
			setAttributeNode(attr) {
				calls.push(['hook.setAttributeNode', attr.name]);
				return 'hook-set';
			},
			setAttributeNodeNS(attr) {
				calls.push(['hook.setAttributeNodeNS', attr.name]);
				return 'hook-setNS';
			},
		},
	});

	const visibleAttrs = [{ name: 'a' }, { name: 'b' }];
	const view = {
		map: nativeMap,
		owner,
		visible: () => visibleAttrs,
		named: (name) => (name === 'src' ? { name: 'src' } : undefined),
	};

	// item uses uint32 coercion and falls back to native when 0 args
	assert.deepEqual(methods.item(view, [1], 'item'), { name: 'b' });
	assert.equal(methods.item(view, [9], 'item'), null);
	assert.equal(methods.item(view, [], 'item'), 'native-item');

	// getNamedItem hides marker/hidden, falls back to named(lower)
	assert.equal(
		methods.getNamedItem(view, ['data-stomp-mark'], 'getNamedItem'),
		null,
	);
	assert.equal(methods.getNamedItem(view, ['type'], 'getNamedItem'), null);
	assert.deepEqual(methods.getNamedItem(view, ['id'], 'getNamedItem'), {
		name: 'id',
	});
	assert.deepEqual(methods.getNamedItem(view, ['SRC'], 'getNamedItem'), {
		name: 'src',
	});

	// getNamedItemNS hides only null/empty ns, allows non-empty ns
	assert.equal(
		methods.getNamedItemNS(view, [null, 'type'], 'getNamedItemNS'),
		null,
	);
	assert.equal(
		methods.getNamedItemNS(view, ['', 'data-stomp-mark'], 'getNamedItemNS'),
		null,
	);
	assert.deepEqual(
		methods.getNamedItemNS(
			view,
			['http://ns.example', 'type'],
			'getNamedItemNS',
		),
		{ ns: 'http://ns.example', local: 'type' },
	);

	// removeNamedItem delegates unseen attrs to empty() map
	assert.equal(
		methods.removeNamedItem(view, ['type'], 'removeNamedItem'),
		'NotFound',
	);
	assert.equal(
		methods.removeNamedItem(view, ['id'], 'removeNamedItem'),
		'removed:id',
	);
	assert.equal(
		methods.removeNamedItemNS(
			view,
			[null, 'data-stomp-mark'],
			'removeNamedItemNS',
		),
		'NotFound',
	);

	// setNamedItem routes owned/unowned Attr through hooked setAttributeNode; foreign/non-Attr goes native
	assert.equal(
		methods.setNamedItem(view, [new FakeAttr('href', null)], 'setNamedItem'),
		'hook-set',
	);
	assert.equal(
		methods.setNamedItem(view, [new FakeAttr('href', owner)], 'setNamedItem'),
		'hook-set',
	);
	assert.equal(
		methods.setNamedItem(
			view,
			[new FakeAttr('href', otherOwner)],
			'setNamedItem',
		),
		'native-set',
	);
	assert.equal(
		methods.setNamedItem(view, ['not-an-attr'], 'setNamedItem'),
		'native-set',
	);
	assert.equal(
		methods.setNamedItemNS(
			view,
			[new FakeAttr('href', owner)],
			'setNamedItemNS',
		),
		'hook-setNS',
	);
});

test('matchIabSlot classifies desktop and mobile IAB slot dimensions', async () => {
	const { matchIabSlot } = await loadModules();

	assert.equal(matchIabSlot(100, 100, 1280), null);
	assert.equal(matchIabSlot(Number.NaN, 100, 1280), null);
	assert.equal(matchIabSlot(Number.POSITIVE_INFINITY, 100, 1280), null);
	assert.equal(matchIabSlot(200, 100, 1280), null);

	assert.deepEqual(matchIabSlot(970, 250, 1280), {
		kind: 'billboard',
		width: 970,
		height: 250,
	});
	assert.deepEqual(matchIabSlot(728, 90, 1280), {
		kind: 'leaderboard',
		width: 728,
		height: 90,
	});
	assert.deepEqual(matchIabSlot(300, 600, 1280), {
		kind: 'half-page',
		width: 300,
		height: 600,
	});
	assert.deepEqual(matchIabSlot(336, 280, 1280), {
		kind: 'large-rect',
		width: 336,
		height: 280,
	});
	assert.deepEqual(matchIabSlot(300, 250, 1280), {
		kind: 'medium-rect',
		width: 300,
		height: 250,
	});
	assert.deepEqual(matchIabSlot(160, 600, 1280), {
		kind: 'skyscraper',
		width: 160,
		height: 600,
	});

	// mobile viewport (<500)
	assert.deepEqual(matchIabSlot(320, 250, 390), {
		kind: 'medium-rect',
		width: 300,
		height: 250,
	});
	assert.deepEqual(matchIabSlot(320, 50, 390), {
		kind: 'mobile-banner',
		width: 320,
		height: 50,
	});
	assert.equal(matchIabSlot(200, 50, 390), null);
});
