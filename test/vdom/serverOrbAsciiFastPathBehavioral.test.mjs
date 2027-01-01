import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadOrb() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { orbSniff } from './src/server/orb.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { orbSniff } = await loadOrb();

function jsonHeaders(type = 'application/json') {
	return new Headers({ 'content-type': type });
}

describe('orbSniff ASCII Uint32 fast path and non-ASCII fallback', () => {
	test('handles aligned, unaligned byteOffset, and tail-byte ASCII heads', () => {
		const raw = new TextEncoder().encode('xxx{"ok":true}   ');
		for (let offset = 0; offset <= 3; offset++) {
			const sub = raw.subarray(3 - offset, raw.length - offset);
			assert.equal(sub.byteOffset % 4, (3 - offset) % 4);
			const isJson = offset === 0;
			assert.equal(orbSniff(jsonHeaders(), 200, sub), isJson);
		}

		// Large 16KB pure ASCII JSON head (exercises Uint32 loop)
		const big = new TextEncoder().encode(`{"data":"${'a'.repeat(16384)}"}`);
		assert.equal(orbSniff(jsonHeaders(), 200, big), true);
	});

	test('falls back cleanly when high-bit byte appears in prefix, word, tail, or BOM', () => {
		// UTF-8 BOM before JSON object (0xEF, 0xBB, 0xBF)
		const bomJson = new Uint8Array([
			0xef, 0xbb, 0xbf, 0x7b, 0x22, 0x61, 0x22, 0x3a, 0x31, 0x7d,
		]);
		assert.equal(orbSniff(jsonHeaders(), 200, bomJson), true);

		// Non-ASCII byte in unaligned prefix
		const backing = new Uint8Array(32);
		backing.fill(0x20);
		backing[1] = 0xc3;
		backing[2] = 0xa9;
		backing[3] = 0x7b;
		backing[4] = 0x7d;
		assert.equal(
			orbSniff(jsonHeaders('text/plain'), 200, backing.subarray(1)),
			false,
		);

		// Non-ASCII byte in tail bytes after word loop
		const html = new TextEncoder().encode('<!doctype html>caf\u00e9');
		assert.equal(orbSniff(jsonHeaders('text/html'), 200, html), true);
	});
});
