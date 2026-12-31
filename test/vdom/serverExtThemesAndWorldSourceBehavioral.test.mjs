import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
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

test('server extensions themes: isTheme, themeManifest, and themeSections', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/themes.ts',
		'themes',
	);
	try {
		assert.equal(mod.isTheme({ name: 'Plain' }), false);
		assert.equal(mod.isTheme({ name: 'Dark', theme: {} }), true);

		const { manifest, warnings } = mod.themeManifest({
			manifest_version: 3,
			name: 'Dark',
			version: '1.0',
			permissions: ['tabs'],
			background: { service_worker: 'bg.js' },
			theme: { colors: { frame: [0, 0, 0] } },
		});
		assert.equal(manifest.name, 'Dark');
		assert.equal('permissions' in manifest, false);
		assert.equal('background' in manifest, false);
		assert.equal(warnings.length, 2);

		const files = new Map([
			['images/frame.png', new Uint8Array([1, 2, 3])],
			['images/bg@2x.png', new Uint8Array([4, 5])],
		]);
		const sections = await mod.themeSections(
			{
				name: 'Dark',
				theme: {
					colors: { frame: [10, 20, 30] },
					tints: { buttons: [0, 0, 0] },
					properties: { ntp_background_alignment: 'top' },
					images: {
						theme_frame: 'images/frame.png',
						theme_ntp_background: {
							'200_percent': 'images/bg@2x.png',
							bad_scale: 'images/frame.png',
						},
						missing: 'images/nope.png',
						invalid: 42,
					},
				},
			},
			async (path) => files.get(path) ?? null,
		);
		assert.deepEqual(sections.colors, { frame: [10, 20, 30] });
		assert.equal(sections.images.theme_frame.path, 'images/frame.png');
		assert.equal(sections.images.theme_frame.type, 'image/png');
		assert.equal(
			sections.images.theme_ntp_background['200_percent'].path,
			'images/bg@2x.png',
		);
		assert.equal(sections.images.theme_ntp_background.bad_scale, undefined);
		assert.equal(sections.images.missing, undefined);
		assert.equal(sections.images.invalid, undefined);
	} finally {
		cleanup();
	}
});

test('server extensions worldSource: tokenize, worldScript, and worldModule', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/worldSource.ts',
		'worldSource',
	);
	try {
		const tokens = mod.tokenize('const x = `a${1 / 2}b`; return /re/g;');
		assert.ok(tokens.some((t) => t.kind === 'o' && t.text === '/re/g'));
		assert.ok(tokens.some((t) => t.kind === 'p' && t.text === '/'));

		const script = mod.worldScript('import("./a.js"); obj.import("./b.js");');
		assert.equal(script, '$world$import("./a.js"); obj.import("./b.js");');

		const out = mod.worldModule(
			[
				`import def, { a as b } from './dep.js';`,
				`export * as ns from './re.js';`,
				`export const { x, y: z } = { x: 1, y: 2 };`,
				`export default function () { return import.meta.url; }`,
				`const dyn = import('./dyn.js');`,
			].join('\n'),
			'chrome-extension://id/mod file.js',
		);
		assert.ok(
			out.includes('//# sourceURL=chrome-extension://id/mod%20file.js'),
		);
		assert.ok(out.includes('$world$meta'));
		assert.ok(out.includes('$world$import'));

		const desc = new Function(`return ${out}`)();
		assert.deepEqual(desc.i, ['./dep.js', './re.js']);
		assert.deepEqual(desc.b, [
			[0, 'default', 'def'],
			[0, 'a', 'b'],
		]);
		assert.deepEqual(desc.r, [[1, '*', 'ns']]);
		assert.equal(typeof desc.f, 'function');
	} finally {
		cleanup();
	}
});
