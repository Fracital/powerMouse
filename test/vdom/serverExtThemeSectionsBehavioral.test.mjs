import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadThemes() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-themes-sections-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'themes.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/themes.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server extensions themes: themeSections resolves single, scaled, subview, and failing images', async () => {
	const { mod, cleanup } = await loadThemes();
	try {
		const empty = await mod.themeSections({ name: 'Plain' }, async () => null);
		assert.deepEqual(empty.colors, {});
		assert.deepEqual(empty.tints, {});
		assert.deepEqual(empty.properties, {});
		assert.deepEqual(Object.keys(empty.images), []);

		const fullBuf = new Uint8Array([1, 2, 3, 4]);
		const slicedPool = new Uint8Array([9, 9, 5, 6, 7, 9]);
		const subView = slicedPool.subarray(2, 5);
		const files = new Map([
			['img/frame.png', fullBuf],
			['img/bg.jpg', subView],
			['img/bg@2x.png', new Uint8Array([8, 8])],
		]);

		const res = await mod.themeSections(
			{
				name: 'RichTheme',
				theme: {
					colors: { frame: [10, 20, 30] },
					tints: { buttons: [0.5, 0.5, 0.5] },
					properties: { ntp_background_alignment: 'center' },
					images: {
						theme_frame: '/img/frame.png',
						theme_missing: 'img/nope.png',
						theme_throws: 'img/boom.png',
						theme_bad: 123,
						theme_ntp_background: {
							'100_percent': 'img/bg.jpg',
							'200_percent': 'img/bg@2x.png',
							invalid_scale: 'img/frame.png',
						},
					},
				},
			},
			async (path) => {
				if (path === 'img/boom.png') throw new Error('read failed');
				return files.get(path) ?? null;
			},
		);

		assert.deepEqual(res.colors, { frame: [10, 20, 30] });
		assert.deepEqual(res.tints, { buttons: [0.5, 0.5, 0.5] });
		assert.deepEqual(res.properties, { ntp_background_alignment: 'center' });
		assert.deepEqual(Object.keys(res.images).sort(), [
			'theme_frame',
			'theme_ntp_background',
		]);

		assert.equal(res.images.theme_frame.path, 'img/frame.png');
		assert.equal(res.images.theme_frame.type, 'image/png');
		assert.deepEqual(
			new Uint8Array(res.images.theme_frame.bytes),
			new Uint8Array([1, 2, 3, 4]),
		);

		const scaled = res.images.theme_ntp_background;
		assert.deepEqual(Object.keys(scaled).sort(), [
			'100_percent',
			'200_percent',
		]);
		assert.equal(scaled['100_percent'].type, 'image/jpeg');
		assert.deepEqual(
			new Uint8Array(scaled['100_percent'].bytes),
			new Uint8Array([5, 6, 7]),
		);
		assert.equal(scaled['200_percent'].type, 'image/png');
		assert.deepEqual(
			new Uint8Array(scaled['200_percent'].bytes),
			new Uint8Array([8, 8]),
		);
	} finally {
		cleanup();
	}
});
