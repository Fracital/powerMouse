import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w557-beh-'));
	const out = path.join(dir, 'lowerer.mjs');
	await build({
		entryPoints: ['src/realm/compartmentLowerer.ts'],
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

test('rewriteTypeofDocumentAll rewrites document.all checks and skips properties/labels/invalid syntax', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const rw = mod.rewriteTypeofDocumentAll;

		// Fast path and non-matching expressions stay byte-identical.
		assert.equal(rw('const x = 1;'), 'const x = 1;');
		assert.equal(rw('typeof foo.bar'), 'typeof foo.bar');
		assert.equal(rw('obj.typeof document.all'), 'obj.typeof document.all');
		assert.equal(rw('obj?.typeof document.all'), 'obj?.typeof document.all');
		assert.equal(
			rw('const o = { typeof: all };'),
			'const o = { typeof: all };',
		);
		assert.equal(
			rw('typeof document.all "unterminated'),
			'typeof document.all "unterminated',
		);

		// Matching forms rewrite so runtime returns 'undefined' for document.all.
		const cases = [
			'typeof document.all',
			'typeof (document.all)',
			'typeof document?.all',
			'typeof window.document.all',
		];
		for (const expr of cases) {
			const out = rw(expr);
			assert.notEqual(out, expr, `expected rewrite for: ${expr}`);
			assert.ok(out.includes('void 0'), `expected void 0 branch in: ${out}`);
		}
	} finally {
		await cleanup();
	}
});
