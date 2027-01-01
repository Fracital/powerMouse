import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadMemoryMark() {
	const outDir = join(
		tmpdir(),
		`stomp-memory-mark-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'memoryMark.mjs');
	await esbuild.build({
		entryPoints: ['src/memoryMark.ts'],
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

test('memoryMark splitCacheMark, MARKED_KINDS, setCacheMarkSource, and CACHE_MARK_SHAPE (E922)', async () => {
	const { mod, cleanup } = await loadMemoryMark();
	try {
		const {
			CACHE_MARK,
			CACHE_MARK_SHAPE,
			MARKED_KINDS,
			OPAQUE_MARK,
			realmCacheMark,
			setCacheMarkSource,
			splitCacheMark,
		} = mod;

		assert.equal(CACHE_MARK, ';m=');
		assert.deepEqual([...MARKED_KINDS], ['binary', 'binary:set']);
		assert.equal(OPAQUE_MARK, 'o');

		// splitCacheMark with and without mark
		assert.deepEqual(splitCacheMark('binary'), ['binary', '']);
		assert.deepEqual(splitCacheMark('binary;m=abc123'), ['binary', 'abc123']);
		assert.deepEqual(splitCacheMark('binary:set;m=site_key-1'), [
			'binary:set',
			'site_key-1',
		]);

		// setCacheMarkSource sets and clears realmCacheMark
		assert.equal(realmCacheMark(), '');
		setCacheMarkSource(() => 'tok_42');
		assert.equal(realmCacheMark(), 'tok_42');
		setCacheMarkSource(null);
		assert.equal(realmCacheMark(), '');

		// CACHE_MARK_SHAPE accepts base64url (1..64) and rejects /, ;, #, empty, >64
		assert.equal(CACHE_MARK_SHAPE.test('abc123_-XYZ'), true);
		assert.equal(CACHE_MARK_SHAPE.test('a'.repeat(64)), true);
		assert.equal(CACHE_MARK_SHAPE.test('a'.repeat(65)), false);
		assert.equal(CACHE_MARK_SHAPE.test(''), false);
		assert.equal(CACHE_MARK_SHAPE.test('a/b'), false);
		assert.equal(CACHE_MARK_SHAPE.test('a;b'), false);
		assert.equal(CACHE_MARK_SHAPE.test('a#b'), false);
	} finally {
		cleanup();
	}
});
