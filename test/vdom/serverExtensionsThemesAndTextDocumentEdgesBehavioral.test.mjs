import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, stubs = {}) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const plugin = {
		name: 'stub-loader',
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
					return { path: args.path, namespace: 'stub' };
				}
				return null;
			});
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
				contents: stubs[args.path],
				loader: 'js',
			}));
		},
	};
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [plugin],
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

async function readStreamText(stream) {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let out = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		out += decoder.decode(value, { stream: true });
	}
	return out + decoder.decode();
}

test('extensions/themes covers isTheme, themeManifest filtering/warnings, and themeSections image loading', async () => {
	const mod = await loadModule('src/server/extensions/themes.ts');

	// isTheme checks own property only, regardless of value.
	assert.equal(
		mod.isTheme({ manifest_version: 3, name: 'x', theme: null }),
		true,
	);
	assert.equal(mod.isTheme({ manifest_version: 3, name: 'x' }), false);
	const inherited = Object.create({ theme: {} });
	inherited.name = 'x';
	assert.equal(mod.isTheme(inherited), false);

	// themeManifest keeps allowed keys and emits warnings for ignored keys.
	const { manifest, warnings } = mod.themeManifest({
		manifest_version: 3,
		name: 'Dark',
		short_name: 'Dk',
		version: '1.0',
		version_name: '1.0-beta',
		description: 'desc',
		author: 'me',
		homepage_url: 'https://example.com',
		update_url: 'https://example.com/u',
		default_locale: 'en',
		minimum_chrome_version: '120',
		key: 'abc',
		icons: { 16: 'i.png' },
		theme: { colors: {} },
		background: { service_worker: 'bg.js' },
		permissions: ['tabs'],
		content_scripts: [],
	});
	assert.equal(manifest.name, 'Dark');
	assert.equal(manifest.minimum_chrome_version, '120');
	assert.equal('background' in manifest, false);
	assert.equal('permissions' in manifest, false);
	assert.equal('content_scripts' in manifest, false);
	assert.deepEqual(warnings, [
		'"background" is ignored: a theme runs no code and has no permissions',
		'"permissions" is ignored: a theme runs no code and has no permissions',
		'"content_scripts" is ignored: a theme runs no code and has no permissions',
	]);

	// themeSections handles colors/tints/properties defaults, string & scaled images, slices, and failures.
	const backing = new Uint8Array([0, 1, 2, 3, 4]);
	const sliced = backing.subarray(1, 4);
	const files = new Map([
		['images/frame.png', sliced],
		['images/ntp_100.png', new Uint8Array([9, 8])],
	]);
	const result = await mod.themeSections(
		{
			manifest_version: 3,
			name: 'T',
			theme: {
				colors: { frame: [10, 20, 30] },
				tints: ['not-an-object'],
				properties: null,
				images: {
					theme_frame: 'images/frame.png',
					missing: 'images/nope.png',
					bad_path: '../secret.png',
					boom: 'images/throw.png',
					invalid_type: 42,
					theme_ntp: {
						'100_percent': 'images/ntp_100.png',
						'200_percent': 'images/missing_200.png',
						bad_scale: 'images/ntp_100.png',
					},
				},
			},
		},
		async (p) => {
			if (p === 'images/throw.png') throw new Error('read failed');
			return files.get(p) ?? null;
		},
	);
	assert.deepEqual(result.colors, { frame: [10, 20, 30] });
	assert.deepEqual(result.tints, {});
	assert.deepEqual(result.properties, {});
	assert.equal(result.images.theme_frame.path, 'images/frame.png');
	assert.equal(result.images.theme_frame.type, 'image/png');
	assert.deepEqual(
		[...new Uint8Array(result.images.theme_frame.bytes)],
		[1, 2, 3],
	);
	assert.equal('missing' in result.images, false);
	assert.equal('bad_path' in result.images, false);
	assert.equal('boom' in result.images, false);
	assert.equal('invalid_type' in result.images, false);
	assert.equal(
		result.images.theme_ntp['100_percent'].path,
		'images/ntp_100.png',
	);
	assert.equal('200_percent' in result.images.theme_ntp, false);
	assert.equal('bad_scale' in result.images.theme_ntp, false);
});

test('extensions/textDocument covers textDocumentKind and textDocumentBody streaming/escaping/charset/cancel', async () => {
	const mod = await loadModule('src/server/extensions/textDocument.ts');

	// JSON kinds.
	assert.equal(mod.textDocumentKind('application/json'), 'json');
	assert.equal(mod.textDocumentKind('text/json'), 'json');
	assert.equal(mod.textDocumentKind('application/vnd.api+json'), 'json');

	// Script & plain text kinds.
	assert.equal(mod.textDocumentKind('text/plain'), 'text');
	assert.equal(mod.textDocumentKind('text/javascript'), 'text');
	assert.equal(mod.textDocumentKind('text/javascript1.5'), 'text');
	assert.equal(mod.textDocumentKind('application/javascript'), 'text');
	assert.equal(mod.textDocumentKind('application/x-ecmascript'), 'text');
	assert.equal(mod.textDocumentKind('text/jscript'), 'text');

	// Excluded / downloaded types return null.
	assert.equal(mod.textDocumentKind('text/html'), null);
	assert.equal(mod.textDocumentKind('text/xml'), null);
	assert.equal(mod.textDocumentKind('text/xsl'), null);
	assert.equal(mod.textDocumentKind('image/png'), null);
	for (const mime of mod.DOWNLOADED_TEXT) {
		assert.equal(mod.textDocumentKind(mime), null, mime);
	}

	// textDocumentBody escapes &, <, >, and NUL -> U+FFFD for json and text.
	const makeStream = (chunks) =>
		new ReadableStream({
			start(controller) {
				for (const c of chunks) controller.enqueue(c);
				controller.close();
			},
		});

	const jsonHtml = await readStreamText(
		mod.textDocumentBody(
			makeStream([new TextEncoder().encode('{"a":"<&>\0"}')]),
			'application/json',
			'json',
		),
	);
	assert.ok(jsonHtml.includes('<meta charset="utf-8">'));
	assert.ok(jsonHtml.includes('{"a":"&lt;&amp;&gt;\uFFFD"}'));
	assert.ok(
		jsonHtml.endsWith(
			'</pre><div class="json-formatter-container"></div></body></html>',
		),
	);

	// Null body still produces valid wrapper.
	const emptyText = await readStreamText(
		mod.textDocumentBody(null, 'text/plain', 'text'),
	);
	assert.ok(
		emptyText.includes(
			'<pre style="word-wrap: break-word; white-space: pre-wrap;">',
		),
	);
	assert.ok(emptyText.endsWith('</pre></body></html>'));

	// utf-16le charset decoding and unknown charset fallback to UTF-8.
	const utf16Html = await readStreamText(
		mod.textDocumentBody(
			makeStream([new Uint8Array([0x68, 0x00, 0x69, 0x00])]),
			'text/plain; charset="utf-16le"',
			'text',
		),
	);
	assert.ok(utf16Html.includes('hi'));

	const fallbackHtml = await readStreamText(
		mod.textDocumentBody(
			makeStream([new TextEncoder().encode('ok')]),
			'text/plain; charset=not-a-real-encoding',
			'text',
		),
	);
	assert.ok(fallbackHtml.includes('ok'));

	// cancel(reason) forwards to underlying stream reader.
	let cancelledWith;
	const cancellable = new ReadableStream({
		pull() {},
		cancel(reason) {
			cancelledWith = reason;
		},
	});
	const out = mod.textDocumentBody(cancellable, 'text/plain', 'text');
	await out.cancel('stop');
	assert.equal(cancelledWith, 'stop');
});
