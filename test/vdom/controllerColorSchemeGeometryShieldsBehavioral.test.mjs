import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ctrl-cgs-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outScheme = join(outDir, 'colorScheme.mjs');
	const outGeom = join(outDir, 'geometry.mjs');
	const outShields = join(outDir, 'shields.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/controller/colorScheme.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outScheme,
		}),
		esbuild.build({
			entryPoints: ['src/controller/geometry.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outGeom,
		}),
		esbuild.build({
			entryPoints: ['src/controller/shields.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outShields,
		}),
	]);
	const [scheme, geom, shields] = await Promise.all([
		import(pathToFileURL(outScheme).href),
		import(pathToFileURL(outGeom).href),
		import(pathToFileURL(outShields).href),
	]);
	return {
		scheme,
		geom,
		shields,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('controller colorScheme, geometry, and shields behavioral', async () => {
	const { scheme, geom, shields, cleanup } = await loadModules();
	const prevWindow = globalThis.window;
	const prevGetComputedStyle = globalThis.getComputedStyle;
	try {
		// colorScheme: schemeOf
		assert.equal(scheme.schemeOf('light'), 'light');
		assert.equal(scheme.schemeOf('dark'), 'dark');
		assert.equal(scheme.schemeOf('auto'), undefined);
		assert.equal(scheme.schemeOf(null), undefined);

		// colorScheme: frameColorScheme (cross-origin contentWindow fallback to computedStyle & matchMedia)
		const makeView = (colorScheme, parentDark) => ({
			matchMedia: function () {
				return { matches: this === fakeInner ? true : parentDark };
			},
			getComputedStyle: () => ({ colorScheme }),
		});
		const fakeInner = {};
		assert.equal(
			scheme.frameColorScheme({
				contentWindow: fakeInner,
				ownerDocument: { defaultView: makeView('light', false) },
			}),
			'dark',
		);
		assert.equal(
			scheme.frameColorScheme({
				contentWindow: null,
				ownerDocument: { defaultView: makeView('only dark', false) },
			}),
			'dark',
		);
		assert.equal(
			scheme.frameColorScheme({
				contentWindow: null,
				ownerDocument: { defaultView: makeView('light dark', true) },
			}),
			'dark',
		);
		assert.equal(
			scheme.frameColorScheme({
				contentWindow: null,
				ownerDocument: { defaultView: makeView('normal', false) },
			}),
			'light',
		);

		// geometry: measureGeometry, shareGeometry, sharedGeometry, GeometryWatch
		const fakeWin = {
			innerWidth: 1000,
			innerHeight: 700,
			outerWidth: 1016,
			outerHeight: 780,
			length: 1,
		};
		fakeWin.top = fakeWin;
		const frameWin = {};
		fakeWin[0] = frameWin;
		const fakeFrame = {
			contentWindow: frameWin,
			isConnected: true,
			clientLeft: 2,
			clientTop: 3,
			clientWidth: 800,
			clientHeight: 500,
			getBoundingClientRect: () => ({ left: 10, top: 20 }),
		};
		globalThis.window = fakeWin;
		globalThis.getComputedStyle = () => ({
			paddingLeft: '4px',
			paddingTop: '5px',
			paddingRight: '6px',
			paddingBottom: '7px',
		});

		const measured = geom.measureGeometry([fakeFrame]);
		assert.deepEqual(measured, {
			chrome: [16, 80],
			frames: [[16, 28, 210, 212]],
		});

		const target = {};
		geom.shareGeometry(target, {
			chrome: [12, Number.NaN],
			frames: [
				[1, 2, Number.POSITIVE_INFINITY, 4],
				[1, 2],
			],
		});
		const shared = geom.sharedGeometry(target);
		assert.deepEqual(shared, {
			chrome: [12, 0],
			frames: [[1, 2, 0, 4], null],
		});
		assert.equal(Object.isFrozen(shared), true);
		assert.equal(Object.isFrozen(shared.chrome), true);
		assert.equal(Object.isFrozen(shared.frames), true);

		const delivered = [];
		const watch = new geom.GeometryWatch(
			() => [fakeFrame],
			(g) => {
				delivered.push(g);
				return Promise.resolve();
			},
		);
		await watch.update();
		await watch.update(); // unchanged geometry skipped
		assert.equal(delivered.length, 1);
		fakeWin.outerHeight = 790;
		await watch.update();
		assert.equal(delivered.length, 2);
		assert.deepEqual(delivered[1].chrome, [16, 90]);

		// shields: createShields
		const pushes = [];
		const changes = [];
		const mgr = shields.createShields(
			(list) => pushes.push(list),
			(host, state) => changes.push([host, state]),
		);
		assert.equal(mgr.has('Example.COM'), false);
		assert.deepEqual(mgr.get('Example.COM'), {
			...shields.DEFAULT_SHIELDS,
			host: 'example.com',
		});
		const updated = mgr.set('Example.COM', {
			enabled: false,
			blockScripts: true,
		});
		assert.equal(mgr.has('example.com'), true);
		assert.equal(updated.enabled, false);
		assert.equal(updated.blockScripts, true);
		assert.equal(pushes.length, 1);
		assert.equal(changes.length, 1);
		assert.equal(changes[0][0], 'example.com');

		mgr.replace([
			null,
			{ host: '' },
			{ host: 'Other.TEST', mode: 'aggressive' },
		]);
		assert.equal(mgr.has('example.com'), false);
		assert.equal(mgr.has('other.test'), true);
		assert.equal(mgr.get('other.test').mode, 'aggressive');
		assert.equal(mgr.all().length, 1);
		assert.equal(pushes.length, 2);
	} finally {
		if (prevWindow === undefined) delete globalThis.window;
		else globalThis.window = prevWindow;
		if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle;
		else globalThis.getComputedStyle = prevGetComputedStyle;
		cleanup();
	}
});
