import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-root-rc-nsm-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outCtx = join(outDir, 'rewriterContext.mjs');
	const outNsm = join(outDir, 'noSourceMaps.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/rewriterContext.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outCtx,
		}),
		esbuild.build({
			entryPoints: ['src/noSourceMaps.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outNsm,
		}),
	]);
	const [ctx, nsm] = await Promise.all([
		import(pathToFileURL(outCtx).href),
		import(pathToFileURL(outNsm).href),
	]);
	return {
		ctx,
		nsm,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('root rewriterContext and noSourceMaps behavioral', async () => {
	const { ctx, nsm, cleanup } = await loadModules();
	try {
		// rewriterContext: enter parses tuple, applies defaults, caches identical string
		const text1 = JSON.stringify([
			'https://example.com/page',
			'generic',
			'key1',
			'/stomp/a/',
			null,
			['https://example.com', 'https://proxy.example'],
			['/stomp/'],
			'mark123',
		]);
		const entered1 = ctx.enter(text1);
		assert.equal(entered1.url.toString(), 'https://example.com/page');
		assert.equal(entered1.url.mark, 'mark123');
		assert.equal(entered1.config.directory, '/stomp/a/');
		assert.equal(entered1.config.codec, 'generic');
		assert.equal(ctx.enter(text1), entered1);

		// Different text replaces cached context and clears optional fields
		const text2 = JSON.stringify([
			'https://other.test/home',
			'xor',
			'key2',
			'/stomp/b/',
			{ codec: 'xor', directory: '/stomp/b/', scope: '/stomp/' },
			null,
			['/stomp/'],
		]);
		const entered2 = ctx.enter(text2);
		assert.notEqual(entered2, entered1);
		assert.equal(entered2.url.toString(), 'https://other.test/home');
		assert.equal(entered2.url.mark, '');
		assert.equal(entered2.config.scope, '/stomp/');

		// noSourceMaps stubs throw
		assert.throws(() => new nsm.SourceNode(), /print no source maps/);
		assert.throws(() => new nsm.SourceMapGenerator(), /print no source maps/);
	} finally {
		cleanup();
	}
});
