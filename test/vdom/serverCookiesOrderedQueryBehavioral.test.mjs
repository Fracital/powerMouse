import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let mod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-cookies-ord-'));
	const out = join(tmpDir, 'Cookies.mjs');
	await esbuild.build({
		entryPoints: ['src/server/Cookies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		outfile: out,
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('ordered() rejects malformed queries and accepts plain and percent-encoded queries', async () => {
	const store = new mod.default();
	const missing = await store.ordered(
		new Request('https://example.test/cookies', {
			method: 'POST',
			body: '[]',
		}),
	);
	assert.equal(missing.status, 400);

	const badSeq = await store.ordered(
		new Request('https://example.test/cookies?sender=abc&seq=1.5&base=1', {
			method: 'POST',
			body: '[]',
		}),
	);
	assert.equal(badSeq.status, 400);

	const plain = await store.ordered(
		new Request(
			'https://example.test/cookies?sender=s1&seq=1&base=1&extra=ok#frag',
			{
				method: 'POST',
				body: JSON.stringify([
					'a=1',
					'https://example.test/',
					'https://example.test',
				]),
			},
		),
	);
	assert.equal(plain.status, 200);

	const encoded = await store.ordered(
		new Request('https://example.test/cookies?sender=s%202&seq=1&base=1', {
			method: 'POST',
			body: JSON.stringify([
				'b=2',
				'https://example.test/',
				'https://example.test',
			]),
		}),
	);
	assert.equal(encoded.status, 200);
});
