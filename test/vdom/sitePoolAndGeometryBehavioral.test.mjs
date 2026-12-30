import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

function makeMemoryStorage() {
	const map = new Map();
	return {
		get length() {
			return map.size;
		},
		key: (i) => Array.from(map.keys())[i] ?? null,
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => map.set(k, String(v)),
		removeItem: (k) => map.delete(k),
		clear: () => map.clear(),
	};
}

test('sitePool validates origins and SiteSlots assigns, avoids from/dead, coalesces, and rejects when all dead', async () => {
	const { poolOrigins, SiteSlots } = await loadModule(
		'src/controller/sitePool.ts',
	);

	assert.deepEqual(
		poolOrigins(
			{
				origins: [
					'https://a.example/',
					'https://a.example',
					'http://b.example:8080',
				],
			},
			'https://host.example',
		),
		['https://a.example', 'http://b.example:8080'],
	);
	assert.throws(
		() => poolOrigins({ origins: ['ftp://a.example'] }, 'https://host.example'),
		TypeError,
	);
	assert.throws(
		() =>
			poolOrigins(
				{ origins: ['https://host.example'] },
				'https://host.example',
			),
		TypeError,
	);
	assert.throws(
		() => poolOrigins({ origins: [] }, 'https://host.example'),
		TypeError,
	);

	const storage = makeMemoryStorage();
	const slots = new SiteSlots(
		['https://s1.example', 'https://s2.example'],
		storage,
		Promise.resolve(null),
	);

	assert.equal(await slots.known('alpha.example'), null);
	assert.equal(slots.last(), null);
	assert.equal(await slots.next(), 'https://s1.example');

	// Concurrent originOf coalesces to one slot
	const [a1, a2] = await Promise.all([
		slots.originOf('alpha.example'),
		slots.originOf('alpha.example'),
	]);
	assert.equal(a1, 'https://s1.example');
	assert.equal(a2, a1);
	assert.equal(await slots.known('alpha.example'), 'https://s1.example');
	assert.equal(slots.usedHere('https://s1.example'), true);
	assert.equal(slots.last(), 'https://s1.example');

	// Second site avoids 'from' slot and gets empty slot s2
	const b = await slots.originOf('beta.example', 'https://s1.example');
	assert.equal(b, 'https://s2.example');

	// Dead slot is skipped
	const dead = new Set(['https://s1.example']);
	assert.equal(slots.last(dead), 'https://s2.example');
	const c = await slots.originOf('gamma.example', undefined, dead);
	assert.equal(c, 'https://s2.example');

	// All slots dead rejects
	const allDead = new Set(['https://s1.example', 'https://s2.example']);
	assert.equal(await slots.next(allDead), null);
	await assert.rejects(
		() => slots.originOf('delta.example', undefined, allDead),
		/no slot of the site pool answers/,
	);
});

test('controller/geometry freezes shared geometry, coerces non-finite numbers, and guards GeometryWatch.update', async () => {
	const { shareGeometry, sharedGeometry, GeometryWatch } = await loadModule(
		'src/controller/geometry.ts',
	);

	const target = {};
	shareGeometry(target, {
		chrome: [Number.NaN, Number.POSITIVE_INFINITY],
		frames: [[10, 20, Number.NaN, Number.NEGATIVE_INFINITY], null, [1, 2]],
	});
	const shared = sharedGeometry(target);
	assert.equal(Object.isFrozen(shared), true);
	assert.equal(Object.isFrozen(shared.chrome), true);
	assert.equal(Object.isFrozen(shared.frames), true);
	assert.deepEqual(shared.chrome, [0, 0]);
	assert.deepEqual(shared.frames, [[10, 20, 0, 0], null, null]);

	let delivered = false;
	const watch = new GeometryWatch(
		() => {
			throw new Error('no dom');
		},
		() => {
			delivered = true;
		},
	);
	await watch.update();
	assert.equal(delivered, false);
});
