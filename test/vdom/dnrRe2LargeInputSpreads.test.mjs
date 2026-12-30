import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadRe2() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-re2-spread-'));
	const outfile = path.join(dir, 're2.mjs');
	await build({
		entryPoints: ['src/extensions/dnr/re2.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('re2 rejects huge unicode/posix/named-capture names without RangeError stack overflow', async () => {
	const { mod, cleanup } = await loadRe2();
	try {
		const bigName = 'a'.repeat(150_000);
		for (const pat of [
			`[\\p{${bigName}}]`,
			`[[:${bigName}:]]`,
			`(?P<${bigName}>x)`,
		]) {
			assert.throws(
				() => mod.compileRe2(pat),
				(err) => !(err instanceof RangeError),
				`Expected non-RangeError for pattern length ${pat.length}`,
			);
		}
	} finally {
		await cleanup();
	}
});
