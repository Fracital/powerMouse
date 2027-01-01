import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOrb() {
	const entry = path.resolve('src/server/orb.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('orbByHeaders classifies JS, safelisted, never-sniffed, 206, and nosniff responses', async () => {
	const { orbByHeaders } = await loadOrb();

	// JS and safelisted types allow immediately
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/javascript' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'Application/JavaScript; charset=utf-8' }),
			200,
		),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/javascript1.5' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/css' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'image/svg+xml' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/vtt' }), 200),
		'allow',
	);

	// Never-sniffed types and prefixes block unconditionally
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/pdf' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/event-stream' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type':
					'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'application/vnd.ms-excel' }),
			200,
		),
		'block',
	);

	// 206 partial response blocks listed HTML/XML/JSON but sniffs others
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/ld+json' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/atom+xml' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'application/octet-stream' }),
			206,
		),
		'sniff',
	);

	// nosniff blocks listed types and text/plain, including mixed-case comma list
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'text/plain',
				'x-content-type-options': '  NoSniff , other',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'application/json',
				'x-content-type-options': 'nosniff',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'image/png',
				'x-content-type-options': 'nosniff',
			}),
			200,
		),
		'sniff',
	);
	assert.equal(orbByHeaders(new Headers(), 200), 'sniff');
});

test('orbMedia recognizes PNG and JPEG magic bytes and rejects short or text inputs', async () => {
	const { orbMedia } = await loadOrb();

	assert.equal(orbMedia(new Uint8Array([])), false);
	assert.equal(orbMedia(new Uint8Array([0x89])), false);
	assert.equal(orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d])), true);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), true);
	assert.equal(orbMedia(new TextEncoder().encode('<html>hi</html>')), false);
});
