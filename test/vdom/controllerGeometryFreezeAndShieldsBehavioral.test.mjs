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

const { shareGeometry, sharedGeometry } = await loadModule(
	'src/controller/geometry.ts',
);
const { DEFAULT_SHIELDS, createShields } = await loadModule(
	'src/controller/shields.ts',
);

describe('src/controller/geometry shareGeometry and sharedGeometry', () => {
	test('deeply freezes chrome/frames tuples and sanitizes non-finite numbers to 0', () => {
		const target = {};
		shareGeometry(target, {
			chrome: [NaN, Infinity],
			frames: [[10, -Infinity, 200, 300], null],
		});
		const got = sharedGeometry(target);
		assert.ok(got);
		assert.equal(Object.isFrozen(got), true);
		assert.equal(Object.isFrozen(got.chrome), true);
		assert.equal(Object.isFrozen(got.frames), true);
		assert.equal(Object.isFrozen(got.frames[0]), true);
		assert.deepEqual(got.chrome, [0, 0]);
		assert.deepEqual(got.frames, [[10, 0, 200, 300], null]);
	});
});

describe('src/controller/shields createShields', () => {
	test('normalizes hosts, applies defaults, filters invalid replace entries, and notifies after updates', () => {
		const pushes = [];
		const changes = [];
		const shields = createShields(
			(list) => pushes.push(list),
			(host, state) => changes.push([host, state.mode, shields.has(host)]),
		);

		assert.equal(shields.has('example.com'), false);
		assert.deepEqual(shields.get('EXAMPLE.COM'), {
			...DEFAULT_SHIELDS,
			host: 'example.com',
		});

		const updated = shields.set('Example.COM', { mode: 'strict' });
		assert.equal(updated.host, 'example.com');
		assert.equal(updated.mode, 'strict');
		assert.equal(pushes.length, 1);
		assert.deepEqual(changes, [['example.com', 'strict', true]]);

		shields.replace([
			{ host: 'ONE.EXAMPLE', enabled: false },
			null,
			{ host: '' },
			{ noHost: true },
		]);
		assert.equal(shields.has('example.com'), false);
		assert.equal(shields.has('one.example'), true);
		assert.equal(shields.get('one.example').enabled, false);
		assert.equal(shields.all().length, 1);
		assert.equal(pushes.length, 2);
	});
});
