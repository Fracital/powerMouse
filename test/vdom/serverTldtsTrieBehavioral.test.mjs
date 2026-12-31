import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadTldtsTrie(trieJson) {
	const outDir = join(
		tmpdir(),
		`stomp-tldts-trie-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'tldtsTrie.mjs');
	const escaped = trieJson.replaceAll('*/', '*\u0001/');
	const bannerJs = `function __stompSwParts() { /*\u0002tldts-trie\u0003${escaped}*/ }`;
	await esbuild.build({
		entryPoints: ['src/server/tldtsTrie.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		banner: { js: bannerJs },
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server tldtsTrie parses swPart tldts-trie into typed arrays and metadata', async () => {
	const payload = JSON.stringify({
		nodeFlags: [0, 1, 255],
		edgeStart: [0, 3, 65535],
		edgeLength: [1, 2, 200],
		edgeChild: [2, 4, 1024],
		labelText: 'comorg*/net',
		rulesRoot: 11,
		exceptionsRoot: 23,
	});
	const { mod, cleanup } = await loadTldtsTrie(payload);
	try {
		assert.ok(mod.nodeFlags instanceof Uint8Array);
		assert.deepEqual(Array.from(mod.nodeFlags), [0, 1, 255]);

		assert.ok(mod.edgeStart instanceof Uint16Array);
		assert.deepEqual(Array.from(mod.edgeStart), [0, 3, 65535]);

		assert.ok(mod.edgeLength instanceof Uint8Array);
		assert.deepEqual(Array.from(mod.edgeLength), [1, 2, 200]);

		assert.ok(mod.edgeChild instanceof Uint16Array);
		assert.deepEqual(Array.from(mod.edgeChild), [2, 4, 1024]);

		assert.equal(mod.labelText, 'comorg*/net');
		assert.equal(mod.rulesRoot, 11);
		assert.equal(mod.exceptionsRoot, 23);
	} finally {
		cleanup();
	}
});
