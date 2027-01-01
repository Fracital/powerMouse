import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadOrb() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { orbSniff } from './src/server/orb.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

const bytes = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
const concat = (a, b) => {
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
};

test('orbSniff handles HTML comments, tag boundaries, and non-matching prefixes', async () => {
	const { orbSniff } = await loadOrb();
	const html = new Headers({ 'content-type': 'text/html' });

	assert.equal(orbSniff(html, 200, bytes('<!-- a --><!-- b --><div>')), true);
	assert.equal(orbSniff(html, 200, bytes('<!-- unclosed <div>')), false);
	assert.equal(orbSniff(html, 200, bytes('<a\thref="">')), true);
	assert.equal(orbSniff(html, 200, bytes('<a/href="">')), true);
	assert.equal(orbSniff(html, 200, bytes('<a\f>')), true);
	assert.equal(orbSniff(html, 200, bytes('<apple>')), false);
	assert.equal(orbSniff(html, 200, bytes('plain text')), false);
});

test('orbSniff strips UTF-8 and UTF-16 BOMs before sniffing content', async () => {
	const { orbSniff } = await loadOrb();
	const html = new Headers({ 'content-type': 'text/html' });
	const xml = new Headers({ 'content-type': 'application/xml' });
	const json = new Headers({ 'content-type': 'application/json' });

	assert.equal(
		orbSniff(
			html,
			200,
			concat(new Uint8Array([0xef, 0xbb, 0xbf]), bytes('<html>')),
		),
		true,
	);
	assert.equal(
		orbSniff(
			xml,
			200,
			concat(new Uint8Array([0xfe, 0xff]), bytes('<?xml version="1.0"?>')),
		),
		true,
	);
	assert.equal(
		orbSniff(json, 200, concat(new Uint8Array([0xff, 0xfe]), bytes('{"k":1}'))),
		true,
	);
});

test('orbSniff checks JSON object keys, escapes, and XSSI prefixes', async () => {
	const { orbSniff } = await loadOrb();
	const json = new Headers({ 'content-type': 'application/json' });
	const oct = new Headers({ 'content-type': 'application/octet-stream' });

	assert.equal(orbSniff(json, 200, bytes(' \t { "a\\"b" \n : 1 }')), true);
	assert.equal(orbSniff(json, 200, bytes('{"a\\\nb":1}')), false);
	assert.equal(orbSniff(json, 200, bytes('[1, 2, 3]')), false);
	assert.equal(orbSniff(json, 200, bytes('42')), false);

	for (const xssi of [") ] } '", '{ } &&', 'FOR ( ; ; ) ;', 'While ( 1 ) ;']) {
		assert.equal(
			orbSniff(oct, 200, bytes(xssi)),
			true,
			`expected block for ${xssi}`,
		);
	}
	assert.equal(orbSniff(oct, 200, bytes('var x = 1;')), false);
});

test('orbSniff enforces status, empty content-type, and media type mismatch rules', async () => {
	const { orbSniff } = await loadOrb();

	assert.equal(orbSniff(new Headers(), 200, bytes('<html>')), false);
	assert.equal(
		orbSniff(new Headers({ 'content-type': 'text/plain' }), 404, bytes('ok')),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'image/png' }),
			200,
			bytes('not-a-png'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'image/png' }),
			200,
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		),
		false,
	);
});
