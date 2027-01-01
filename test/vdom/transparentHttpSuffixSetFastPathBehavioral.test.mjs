import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadTransparentHttp() {
	const outDir = join(
		tmpdir(),
		`stomp-transparent-http-set-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'transparentHttp.mjs');
	await esbuild.build({
		entryPoints: ['src/transport/transparentHttp.ts'],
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

test('compileDomainMatcher: suffix Set dot-walk matches label boundaries and ignores empty wildcards', async () => {
	const { mod, cleanup } = await loadTransparentHttp();
	try {
		// Empty wildcard patterns must not collapse into '*'.
		const emptyWild = mod.compileDomainMatcher(['', '.', '*.', '*..', '  ']);
		assert.equal(emptyWild('example.com'), false);
		assert.equal(emptyWild('a.example.com'), false);

		// Mixed exact, '*.', and '.' patterns with trailing dots and uppercase.
		const match = mod.compileDomainMatcher([
			'exact.example',
			'*.Sub.Example.COM.',
			'.cdn.net',
			'*.',
			'*..',
		]);
		assert.equal(match('EXACT.EXAMPLE.'), true);
		assert.equal(match('x.exact.example'), false);
		assert.equal(match('a.sub.example.com'), true);
		assert.equal(match('a.b.sub.example.com.'), true);
		assert.equal(match('sub.example.com'), false);
		assert.equal(match('evilsub.example.com'), false);
		assert.equal(match('edge.cdn.net'), true);
		assert.equal(match('cdn.net'), false);
		assert.equal(match('notcdn.net'), false);
		assert.equal(match(''), false);

		// Exact wildcard '*' matches every non-empty host.
		const all = mod.compileDomainMatcher(['*']);
		assert.equal(all('example.com'), true);
		assert.equal(all('   '), false);

		// Many wildcard rules still match accurately.
		const rules = Array.from({ length: 64 }, (_, i) => `*.d${i}.example.test`);
		const many = mod.compileDomainMatcher(rules);
		assert.equal(many('a.d0.example.test'), true);
		assert.equal(many('a.b.d63.example.test'), true);
		assert.equal(many('d63.example.test'), false);
		assert.equal(many('a.d64.example.test'), false);
	} finally {
		cleanup();
	}
});
