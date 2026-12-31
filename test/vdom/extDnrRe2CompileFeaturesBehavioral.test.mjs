import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { compileRE2 } from './src/extensions/dnr/re2.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

const mod = await loadBundle();
const OPTS = { caseSensitive: true, requireCapturing: false };

test('compileRE2 rejects lookaround, backreferences, and invalid repeats', () => {
	assert.equal(mod.compileRE2('a(?=b)', OPTS).ok, false);
	assert.equal(mod.compileRE2('(?<=a)b', OPTS).ok, false);
	assert.equal(mod.compileRE2('(a)\\1', OPTS).ok, false);
	assert.equal(mod.compileRE2('a{5,2}', OPTS).ok, false);
});

test('compileRE2 handles inline flags, named captures, POSIX classes, and required literal atoms', () => {
	const ci = mod.compileRE2('(?i)hello', OPTS);
	assert.equal(ci.ok, true);
	const ciRe = new RegExp(ci.source, ci.flags);
	assert.equal(ciRe.test('HeLLo'), true);

	const named = mod.compileRE2('^(?P<scheme>https)://(?<host>[^/]+)/', {
		caseSensitive: true,
		requireCapturing: true,
	});
	assert.equal(named.ok, true);
	const namedRe = new RegExp(named.source, named.flags);
	assert.equal(namedRe.test('https://example.com/'), true);

	const posix = mod.compileRE2('^[[:digit:]]{3}$', OPTS);
	assert.equal(posix.ok, true);
	const posixRe = new RegExp(posix.source, posix.flags);
	assert.equal(posixRe.test('404'), true);
	assert.equal(posixRe.test('40a'), false);

	const atoms = mod.compileRE2('^https://tracker\\.example\\.com/pixel', OPTS);
	assert.equal(atoms.ok, true);
	assert.ok(Array.isArray(atoms.required));
	assert.ok(atoms.required.some((s) => s.includes('tracker.example.com')));
});
