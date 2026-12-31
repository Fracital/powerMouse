import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { orbSniff } from './src/server/orb.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { orbSniff } = mod;

describe('src/server/orb.ts orbSniff latin1 decode behavioral', () => {
	test('handles UTF-8 BOM, HTML/JSON/XML, and >16KB buffers identically', () => {
		const enc = new TextEncoder();
		const bomHtml = new Uint8Array([
			0xef,
			0xbb,
			0xbf,
			...enc.encode('<!doctype html><html>'),
		]);
		assert.equal(
			orbSniff(new Headers({ 'content-type': 'text/plain' }), 200, bomHtml),
			true,
		);

		const jsonHeaders = new Headers({ 'content-type': 'application/json' });
		assert.equal(orbSniff(jsonHeaders, 200, enc.encode('{"ok":true}')), true);
		assert.equal(
			orbSniff(jsonHeaders, 200, enc.encode('plain text not json')),
			false,
		);

		const pad = ' '.repeat(0x4100);
		assert.equal(
			orbSniff(
				new Headers({ 'content-type': 'text/html' }),
				200,
				enc.encode(`${pad}<html><body>hi</body></html>`),
			),
			true,
		);
		assert.equal(
			orbSniff(
				new Headers({ 'content-type': 'text/html' }),
				200,
				new Uint8Array(0x4100).fill(0x80),
			),
			false,
		);
	});
});
