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
		`stomp-ctrl-scheme-geom-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const schemeOut = join(outDir, 'colorScheme.mjs');
	const geomOut = join(outDir, 'geometry.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/controller/colorScheme.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: schemeOut,
		}),
		esbuild.build({
			entryPoints: ['src/controller/geometry.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: geomOut,
		}),
	]);
	const [colorScheme, geometry] = await Promise.all([
		import(pathToFileURL(schemeOut).href),
		import(pathToFileURL(geomOut).href),
	]);
	return {
		colorScheme,
		geometry,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('colorScheme schemeOf and frameColorScheme resolve light/dark across same-origin and cross-origin frames (E1157)', async () => {
	const { colorScheme, cleanup } = await loadModules();
	try {
		const { frameColorScheme, schemeOf } = colorScheme;

		assert.equal(schemeOf('dark'), 'dark');
		assert.equal(schemeOf('light'), 'light');
		assert.equal(schemeOf('system'), undefined);
		assert.equal(schemeOf(''), undefined);
		assert.equal(schemeOf(null), undefined);
		assert.equal(schemeOf(undefined), undefined);
		assert.equal(schemeOf(123), undefined);

		const makeCrossOriginEl = (cssColorScheme, parentDark) => {
			const el = {
				ownerDocument: {
					defaultView: {
						getComputedStyle: () => ({ colorScheme: cssColorScheme }),
						matchMedia: () => ({ matches: parentDark }),
					},
				},
			};
			Object.defineProperty(el, 'contentWindow', {
				get: () => {
					throw new Error('cross-origin');
				},
			});
			return el;
		};

		assert.equal(frameColorScheme(makeCrossOriginEl('dark', false)), 'dark');
		assert.equal(frameColorScheme(makeCrossOriginEl('light', true)), 'light');
		assert.equal(
			frameColorScheme(makeCrossOriginEl('only dark', false)),
			'dark',
		);
		assert.equal(
			frameColorScheme(makeCrossOriginEl('light dark', true)),
			'dark',
		);
		assert.equal(frameColorScheme(makeCrossOriginEl('normal', true)), 'dark');
		assert.equal(frameColorScheme(makeCrossOriginEl('normal', false)), 'light');

		const inner = { isInner: true };
		const sameOriginEl = {
			contentWindow: inner,
			ownerDocument: {
				defaultView: {
					matchMedia: function () {
						return { matches: this === inner };
					},
				},
			},
		};
		assert.equal(frameColorScheme(sameOriginEl), 'dark');
		assert.equal(frameColorScheme({}), 'light');
	} finally {
		cleanup();
	}
});

test('geometry shareGeometry and sharedGeometry freeze chrome/frames and sanitize invalid entries (E1157)', async () => {
	const { geometry, cleanup } = await loadModules();
	try {
		const { shareGeometry, sharedGeometry } = geometry;
		const emptyTarget = {};
		assert.equal(sharedGeometry(emptyTarget), undefined);

		const target = {};
		shareGeometry(target, {
			chrome: [16, Number.NaN],
			frames: [[10, 20, 30, Number.POSITIVE_INFINITY], null, [1, 2]],
		});
		const saved = sharedGeometry(target);
		assert.ok(saved);
		assert.equal(Object.isFrozen(saved), true);
		assert.equal(Object.isFrozen(saved.chrome), true);
		assert.equal(Object.isFrozen(saved.frames), true);
		assert.equal(Object.isFrozen(saved.frames[0]), true);
		assert.deepEqual(saved.chrome, [16, 0]);
		assert.deepEqual(saved.frames, [[10, 20, 30, 0], null, null]);
	} finally {
		cleanup();
	}
});
