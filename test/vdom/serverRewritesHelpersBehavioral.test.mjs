import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadRewrites() {
	const outDir = join(
		tmpdir(),
		`stomp-rewrites-helpers-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'rewrites.mjs');
	await esbuild.build({
		entryPoints: ['src/server/rewrites.ts'],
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

test('server rewrites: bodyLength, getMime, and withRefreshMeta', async () => {
	const { mod, cleanup } = await loadRewrites();
	try {
		assert.equal(mod.bodyLength(''), 0);
		assert.equal(mod.bodyLength('hello'), 5);
		assert.equal(mod.bodyLength('\u00e9'), 2);
		assert.equal(mod.bodyLength('\u20ac'), 3);
		assert.equal(mod.bodyLength('\u{1F600}'), 4);
		assert.equal(mod.bodyLength('\ud800'), 3);
		assert.equal(mod.bodyLength('\udc00'), 3);
		assert.equal(mod.bodyLength(new Blob(['abcde'])), 5);
		assert.equal(mod.bodyLength(new ArrayBuffer(12)), 12);
		const view = new Uint8Array(new ArrayBuffer(16), 4, 7);
		assert.equal(mod.bodyLength(view), 7);
		assert.equal(mod.bodyLength(new FormData()), null);
		assert.equal(mod.bodyLength(new URLSearchParams('a=1')), null);

		assert.equal(mod.getMime(''), '');
		assert.equal(mod.getMime('Text/HTML'), 'text/html');
		assert.equal(
			mod.getMime('  Application/JSON ; charset=utf-8 '),
			'application/json',
		);
		assert.equal(mod.getMime('text/plain'), 'text/plain');

		assert.equal(
			mod.withRefreshMeta('<html><body>hi</body></html>', '5; url=/next'),
			'<meta http-equiv="refresh" content="5; url=/next"><html><body>hi</body></html>',
		);
		assert.equal(
			mod.withRefreshMeta(
				'<!DOCTYPE html><html></html>',
				'0; url=https://a.test',
			),
			'<!DOCTYPE html><meta http-equiv="refresh" content="0; url=https://a.test"><html></html>',
		);
		assert.equal(
			mod.withRefreshMeta(
				'\uFEFF  <!doctype HTML>\n<html></html>',
				'1; url="https://a.test/?a=1&b=<2>"',
			),
			'\uFEFF  <!doctype HTML><meta http-equiv="refresh" content="1; url=&quot;https://a.test/?a=1&amp;b=&lt;2>&quot;">\n<html></html>',
		);
	} finally {
		cleanup();
	}
});

test('server rewrites: departingMixedContent and guard helpers', async () => {
	const { mod, cleanup } = await loadRewrites();
	try {
		const codec = {
			encode: (s) => encodeURIComponent(s),
			decode: (s) => decodeURIComponent(s),
		};
		const directory = '/stomp/d1/';
		const prefix = `https://proxy.test${directory}`;
		const encHttp = codec.encode('http://sub.example/frame.html');
		const encHttps = codec.encode('https://sub.example/frame.html');
		const encTop = codec.encode('https://top.example/page.html');

		const httpReq = new Request(`${prefix}html/${encHttp}`);
		const httpsReq = new Request(`${prefix}html/${encHttps}`);
		const badReq = new Request(`${prefix}not-a-valid-route`);

		// top === null is a top-level navigation, never mixed content
		assert.equal(
			mod.departingMixedContent(httpReq, `${prefix}html/${encTop}`, null, {
				directory,
				codec,
			}),
			null,
		);
		// malformed routed URL returns null
		assert.equal(
			mod.departingMixedContent(
				badReq,
				`${prefix}html/${encTop}`,
				'https://top.example',
				{ directory, codec },
			),
			null,
		);
		// https under https is allowed
		assert.equal(
			mod.departingMixedContent(
				httpsReq,
				`${prefix}html/${encTop}`,
				'https://top.example',
				{ directory, codec },
			),
			null,
		);
		// http under https with shields httpsUpgrade redirects 307 to https route
		const upgraded = mod.departingMixedContent(
			httpReq,
			`${prefix}html/${encTop}`,
			'https://top.example',
			{
				directory,
				codec,
				shields: {
					httpsUpgrade: (host) => host === 'top.example',
				},
			},
		);
		assert.ok(upgraded instanceof Response);
		assert.equal(upgraded.status, 307);
		assert.equal(upgraded.headers.get('location'), `${prefix}html/${encHttps}`);
		assert.equal(upgraded.headers.get('cache-control'), 'no-store');

		// Guard helpers tolerate non-string/non-array inputs without throwing
		assert.doesNotThrow(() => mod.abortRequest(123));
		assert.doesNotThrow(() => mod.abortRequest('missing-id'));
		assert.doesNotThrow(() => mod.stopNavigation(null, true));
		assert.doesNotThrow(() => mod.navigationSent(null));
		assert.doesNotThrow(() =>
			mod.navigationSent(`${prefix}html/${encHttp}#frag`),
		);
		assert.doesNotThrow(() => mod.imagesSeen('not-an-array'));
		assert.doesNotThrow(() => mod.imagesSeen([42, `${prefix}binary/img#h`]));
		assert.doesNotThrow(() => mod.noteRequest(httpReq, 'client-1'));
	} finally {
		cleanup();
	}
});
