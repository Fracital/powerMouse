import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entryPoint, label) {
	const outDir = join(
		tmpdir(),
		`stomp-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${label}.mjs`);
	await esbuild.build({
		entryPoints: [entryPoint],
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

test('sha: digestBytes (256/384/512) and sha256Hex match node:crypto across block boundaries', async () => {
	const { mod, cleanup } = await loadModule('src/sha.ts', 'sha');
	try {
		const lengths = [0, 1, 55, 56, 63, 64, 65, 111, 112, 119, 120, 128, 256];
		for (const len of lengths) {
			const input = 'a'.repeat(len);
			const bytes = new TextEncoder().encode(input);
			for (const alg of ['sha256', 'sha384', 'sha512']) {
				const expected = createHash(alg).update(bytes).digest('base64');
				assert.equal(
					mod.digestBytes(alg, bytes),
					expected,
					`${alg} len=${len}`,
				);
			}
			assert.equal(
				mod.sha256Hex(input),
				createHash('sha256').update(bytes).digest('hex'),
				`sha256Hex len=${len}`,
			);
		}
		const emoji = 'https://example.com/\u{1f600}/path';
		assert.equal(
			mod.sha256Hex(emoji),
			createHash('sha256').update(emoji, 'utf8').digest('hex'),
		);
	} finally {
		cleanup();
	}
});

test('SIVCodec: deterministic round-trip, key validation, tamper and wrong-key rejection', async () => {
	const { mod, cleanup } = await loadModule('src/sivCodec.ts', 'sivCodec');
	try {
		const keyA = mod.SIVCodec.generateKey();
		const keyB = mod.SIVCodec.generateKey();
		assert.match(keyA, /^[0-9a-f]{128}$/);
		assert.notEqual(keyA, keyB);

		const a = new mod.SIVCodec(keyA);
		const b = new mod.SIVCodec(keyB);
		for (const text of [
			'',
			'https://example.com/',
			'https://example.com/path?q=1&b=2',
			'a'.repeat(16),
			'a'.repeat(64),
			'https://example.com/\u00e9/\u{1f600}',
		]) {
			const sealed = a.encode(text);
			assert.equal(sealed, a.encode(text));
			assert.equal(a.decode(sealed), text);
			assert.equal(b.decode(sealed), '');
			// Flipping one character invalidates the synthetic IV.
			const flipped = (sealed[0] === 'A' ? 'B' : 'A') + sealed.slice(1);
			assert.equal(a.decode(flipped), '');
		}
		assert.equal(a.decode('short'), '');
	} finally {
		cleanup();
	}
});
