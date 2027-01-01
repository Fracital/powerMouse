import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-themes-textdoc-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export { isTheme, themeManifest, themeSections } from ${JSON.stringify(join(process.cwd(), 'src/server/extensions/themes.ts'))};`,
			`export { DOWNLOADED_TEXT, textDocumentKind, textDocumentBody } from ${JSON.stringify(join(process.cwd(), 'src/server/extensions/textDocument.ts'))};`,
		].join('\n'),
	);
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

test('themes isTheme, themeManifest, and themeSections strip code keys and load scaled images (E1073)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { isTheme, themeManifest, themeSections } = mod;

		assert.equal(isTheme({ name: 'Ext', version: '1.0' }), false);
		assert.equal(isTheme({ name: 'Dark', version: '1.0', theme: {} }), true);

		const { manifest, warnings } = themeManifest({
			manifest_version: 3,
			name: 'Dark',
			version: '1.0',
			theme: {
				colors: { frame: [0, 0, 0] },
				images: {
					theme_frame: 'img/frame.png',
					scaled: { '100_percent': 'img/s1.png', bad: 'img/bad.png' },
					missing: 'img/missing.png',
				},
			},
			permissions: ['tabs'],
			background: { service_worker: 'bg.js' },
		});
		assert.equal('permissions' in manifest, false);
		assert.equal('background' in manifest, false);
		assert.equal(manifest.name, 'Dark');
		assert.equal(warnings.length, 2);

		const files = new Map([
			['img/frame.png', new Uint8Array([1, 2, 3])],
			['img/s1.png', new Uint8Array([4, 5])],
		]);
		const sections = await themeSections(
			manifest,
			async (path) => files.get(path) ?? null,
		);
		assert.deepEqual(sections.colors, { frame: [0, 0, 0] });
		assert.equal(sections.images.theme_frame.path, 'img/frame.png');
		assert.equal(sections.images.scaled['100_percent'].path, 'img/s1.png');
		assert.equal(sections.images.scaled.bad, undefined);
		assert.equal(sections.images.missing, undefined);
	} finally {
		cleanup();
	}
});

test('textDocument DOWNLOADED_TEXT matches textDocumentKind and textDocumentBody escapes HTML and NUL (E1073)', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const { DOWNLOADED_TEXT, textDocumentKind, textDocumentBody } = mod;

		for (const mime of DOWNLOADED_TEXT) {
			assert.equal(textDocumentKind(mime), null, `expected null for ${mime}`);
		}
		assert.equal(textDocumentKind('application/json'), 'json');
		assert.equal(textDocumentKind('application/ld+json'), 'json');
		assert.equal(textDocumentKind('text/javascript'), 'text');
		assert.equal(textDocumentKind('text/plain'), 'text');
		assert.equal(textDocumentKind('text/html'), null);
		assert.equal(textDocumentKind('text/xml'), null);

		const raw = new TextEncoder().encode('<script>&\0ok</script>');
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(raw);
				controller.close();
			},
		});
		const html = await new Response(
			textDocumentBody(body, 'text/plain; charset=utf-8', 'text'),
		).text();
		assert.ok(html.includes('&lt;script&gt;&amp;\uFFFDok&lt;/script&gt;'));
		assert.ok(html.includes('<pre'));
		assert.equal(html.includes('<script>'), false);
	} finally {
		cleanup();
	}
});
