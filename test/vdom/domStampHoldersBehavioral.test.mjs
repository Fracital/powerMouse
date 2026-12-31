import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleStampHolders() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/stampHolders.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-client',
				setup(build) {
					build.onResolve({ filter: /^\.\/Client$/ }, () => ({
						path: 'stub-client',
						namespace: 'stub-client',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-client' }, () => ({
						contents: 'export function addDocumentOpenListener() {}',
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function makeStore(initial = {}) {
	const map = new Map(Object.entries(initial));
	const storage = {
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => {
			map.set(k, String(v));
		},
		removeItem: (k) => {
			map.delete(k);
		},
	};
	return {
		map,
		store: {
			storage,
			getItem: storage.getItem,
			setItem: storage.setItem,
			removeItem: storage.removeItem,
		},
	};
}

test('stampHolders tracks realms, detects othersHold, overflows to MANY, and leaves on pagehide', async () => {
	const origET = globalThis.EventTarget;
	const listeners = new Map();
	class FakeEventTarget {}
	FakeEventTarget.prototype.addEventListener = function (type, cb, capture) {
		listeners.set(type, { cb, capture });
	};
	globalThis.EventTarget = FakeEventTarget;

	try {
		const mod = await bundleStampHolders();
		const { map, store } = makeStore();
		const listKey = '$stomp$held:jar';

		// Initially empty -> othersHold is false.
		assert.equal(mod.othersHold(store, 'jar'), false);

		// hold() records this realm only -> othersHold stays false.
		assert.equal(mod.hold(store, 'jar'), true);
		assert.equal(mod.othersHold(store, 'jar'), false);
		const raw = map.get(listKey);
		assert.ok(raw && raw.length > 0);

		// Another realm added -> othersHold becomes true.
		map.set(listKey, `${raw} other1`);
		assert.equal(mod.othersHold(store, 'jar'), true);

		// Storage error in othersHold conservatively returns true.
		const throwingStore = {
			storage: {},
			getItem() {
				throw new Error('blocked');
			},
			setItem() {},
			removeItem() {},
		};
		assert.equal(mod.othersHold(throwingStore, 'jar'), true);

		// Overflow past MOST (16) sets MANY ('*').
		const manyIds = Array.from({ length: 16 }, (_, i) => `r${i}`).join(' ');
		map.set('$stomp$held:big', manyIds);
		assert.equal(mod.hold(store, 'big'), true);
		assert.equal(map.get('$stomp$held:big'), '*');
		assert.equal(mod.othersHold(store, 'big'), true);

		// onLeave drops copies and removes this realm on pagehide, preserving others and '*'.
		let dropped = 0;
		mod.onLeave(() => {
			dropped += 1;
		});
		assert.equal(listeners.get('pagehide')?.capture, true);
		assert.equal(listeners.get('pageshow')?.capture, true);

		map.set('$stomp$held:solo', raw);
		mod.hold(store, 'solo');

		listeners.get('pagehide').cb();
		assert.equal(dropped, 1);
		assert.equal(map.get(listKey), 'other1');
		assert.equal(map.get('$stomp$held:big'), '*');
		assert.equal(map.has('$stomp$held:solo'), false);

		// While gone, hold() refuses to re-add this realm.
		assert.equal(mod.hold(store, 'after-hide'), false);
		assert.equal(map.has('$stomp$held:after-hide'), false);

		// After pageshow, hold() works again.
		listeners.get('pageshow').cb();
		assert.equal(mod.hold(store, 'after-show'), true);
		assert.ok(map.has('$stomp$held:after-show'));
	} finally {
		globalThis.EventTarget = origET;
	}
});
