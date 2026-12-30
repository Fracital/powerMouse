import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const re2Mod = await loadTsModule('src/extensions/dnr/re2.ts');

test('dnr re2 compileRE2 handles valid patterns, flags, and rejects unsupported syntax', () => {
	const ok = re2Mod.compileRE2('^https://([a-z]+)\\.example\\.com/(.+)$', {
		requireCapturing: true,
	});
	assert.equal(ok.ok, true);
	assert.equal(typeof ok.source, 'string');
	assert.equal(typeof ok.flags, 'string');

	const backRef = re2Mod.compileRE2('(a)\\1', {});
	assert.equal(backRef.ok, false);

	const lookahead = re2Mod.compileRE2('a(?=b)', {});
	assert.equal(lookahead.ok, false);
});

test('dnr re2 checkRewriteString, matchSpans, and replaceFirst handle capturing groups', () => {
	assert.equal(re2Mod.checkRewriteString('\\1/\\2', 2), true);
	assert.equal(re2Mod.checkRewriteString('\\3', 2), false);
	assert.equal(re2Mod.checkRewriteString('plain', 0), true);

	const res = re2Mod.compileRE2('^/old/([a-z]+)/([0-9]+)$', {
		requireCapturing: true,
	});
	assert.equal(res.ok, true);
	const re = new RegExp(res.source, res.flags);

	const spans = re2Mod.matchSpans('/old/foo/42', re);
	assert.ok(spans !== null);

	const replaced = re2Mod.replaceFirst('/old/foo/42', re, '/new/\\1/\\2');
	assert.equal(replaced, '/new/foo/42');

	assert.equal(re2Mod.replaceFirst('/other/path', re, '/new/\\1/\\2'), null);
});
