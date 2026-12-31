import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w604-beh-'));
	const out = path.join(dir, 'orb.mjs');
	await build({
		entryPoints: ['src/server/orb.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('orbSniff blocks XSSI fetch-only prefixes on application/json and text/plain', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const enc = new TextEncoder();
		const prefixes = [
			')]}\'\n{"a":1}',
			'{}&&{"a":1}',
			'for(;;);{"a":1}',
			'while(1);{"a":1}',
		];
		for (const ct of [
			'application/json',
			'text/plain',
			'application/octet-stream',
		]) {
			const headers = new Headers({ 'Content-Type': ct });
			for (const body of prefixes) {
				assert.equal(
					mod.orbSniff(headers, 200, enc.encode(body)),
					true,
					`expected ${ct} with ${body} to be blocked`,
				);
			}
		}

		// benign plain text and JS remain allowed
		assert.equal(
			mod.orbSniff(
				new Headers({ 'Content-Type': 'text/plain' }),
				200,
				enc.encode('hello world'),
			),
			false,
		);
		assert.equal(
			mod.orbSniff(
				new Headers({ 'Content-Type': 'application/json' }),
				200,
				enc.encode('var x = 1;'),
			),
			false,
		);
	} finally {
		await cleanup();
	}
});
