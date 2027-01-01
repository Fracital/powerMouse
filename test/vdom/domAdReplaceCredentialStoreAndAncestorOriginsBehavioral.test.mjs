import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { matchIabSlot } = await loadModule('src/inject/dom/adReplace.ts');
const { ownStoreRefusal } = await loadModule(
	'src/inject/dom/credentialStore.ts',
);
const { ancestorOriginsList } = await loadModule(
	'src/inject/dom/ancestorOriginsList.ts',
);

describe('src/inject/dom/adReplace, credentialStore, and ancestorOriginsList behavioral', () => {
	test('matchIabSlot maps desktop and mobile dimensions to standard IAB slots', () => {
		assert.equal(matchIabSlot(NaN, 250, 1280), null);
		assert.equal(matchIabSlot(100, 250, 1280), null);
		assert.deepEqual(matchIabSlot(320, 50, 390), {
			kind: 'mobile-banner',
			width: 320,
			height: 50,
		});
		assert.deepEqual(matchIabSlot(300, 250, 390), {
			kind: 'medium-rect',
			width: 300,
			height: 250,
		});
		assert.equal(matchIabSlot(250, 250, 390), null);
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
		assert.deepEqual(matchIabSlot(728, 250, 1280), {
			kind: 'billboard',
			width: 970,
			height: 250,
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
		assert.equal(matchIabSlot(200, 100, 1280), null);
	});

	test('ownStoreRefusal returns Chrome refusal tuples by ancestor origins', () => {
		assert.equal(ownStoreRefusal([], 'https://a.example'), null);
		const same = ownStoreRefusal(['https://a.example'], 'https://a.example');
		assert.equal(same[1], 'NotSupportedError');
		const cross = ownStoreRefusal(
			['https://a.example', 'https://b.example'],
			'https://a.example',
		);
		assert.equal(cross[1], 'NotAllowedError');
	});

	test('ancestorOriginsList caches, invalidates, indexes, and falls back to ownList', () => {
		let current = ['https://parent.example', 'https://top.example'];
		const own = { marker: 'own' };
		const proto = {
			get length() {
				return this.marker === 'own' ? 99 : -1;
			},
			item(i) {
				return this.marker === 'own' ? `own:${i}` : `other:${i}`;
			},
			contains(v) {
				return this.marker === 'own' && v === 'own-hit';
			},
		};
		const getList = ancestorOriginsList({
			origins: () => current,
			listPrototype: () => proto,
			ownList: () => own,
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		});

		const first = getList();
		assert.equal(getList(), first);
		assert.equal(first.length, 2);
		assert.equal(first[0], 'https://parent.example');
		assert.equal(first[1], 'https://top.example');
		assert.equal(first.item(1), 'https://top.example');
		assert.equal(first.item(5), null);
		assert.equal(first.contains('https://top.example'), true);
		assert.equal(first.contains('https://nope.example'), false);

		// Missing argument delegates to ownList() native method.
		assert.equal(first.item(), 'own:undefined');
		assert.equal(first.contains(), false);

		// Non-proxied receiver passes through unchanged.
		assert.equal(proto.contains.call(own, 'own-hit'), true);
		assert.equal(proto.item.call({}, 0), 'other:0');

		// Changing ancestors returns a new list object.
		current = ['https://other.example'];
		const second = getList();
		assert.notEqual(second, first);
		assert.equal(second.length, 1);
		assert.equal(second[0], 'https://other.example');
	});
});
