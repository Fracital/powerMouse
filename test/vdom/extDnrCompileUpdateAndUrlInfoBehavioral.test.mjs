import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { compileUpdate } from './src/extensions/dnr/compile.ts';
				export { isSeparator, urlInfo } from './src/extensions/dnr/urlFilter.ts';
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
const ctx = {
	extensionId: 'a'.repeat(32),
	extensionBase: `chrome-extension://${'a'.repeat(32)}/`,
	extensionOrigin: `chrome-extension://${'a'.repeat(32)}`,
};
const limits = {
	rules: 10,
	unsafe: 10,
	regex: 10,
	messages: { rules: 'r', unsafe: 'u', regex: 're' },
};
const rule = (id, urlFilter = `ex${id}.com`) => ({
	id,
	priority: 1,
	action: { type: 'block' },
	condition: { urlFilter },
});

test('compileUpdate rejects duplicate IDs, propagates index errors, and clones source rules', () => {
	const existing = rule(5);
	const dup = mod.compileUpdate([existing], [], [rule(5)], limits, ctx);
	assert.match(dup.error, /Rule with id 5 does not have a unique ID\./);

	const bad = mod.compileUpdate([], [], [rule(6, '')], limits, ctx);
	assert.match(bad.error, /empty value for urlFilter/);

	const added = rule(7);
	const ok = mod.compileUpdate([existing], [], [added], limits, ctx);
	assert.equal(ok.error, undefined);
	assert.equal(ok.source.length, 2);
	added.condition.urlFilter = 'mutated.test';
	assert.equal(ok.source[1].condition.urlFilter, 'ex7.com');
});

test('urlInfo computes host bounds with userinfo and empty hosts, and isSeparator matches Chromium boundaries', () => {
	const withAuth = mod.urlInfo(
		new URL('https://user:pass@Sub.Example.COM:8443/p'),
	);
	assert.equal(
		withAuth.spec.slice(withAuth.hostBegin, withAuth.hostEnd),
		'sub.example.com',
	);
	assert.equal(withAuth.lower, 'https://user:pass@sub.example.com:8443/p');

	const opaque = mod.urlInfo(new URL('data:text/plain,hello'));
	assert.equal(opaque.hostBegin, 0);
	assert.equal(opaque.hostEnd, 0);

	for (const ch of ['/', ':', '?', '&', '=', '^']) {
		assert.equal(
			mod.isSeparator(ch.charCodeAt(0)),
			true,
			`expected separator: ${ch}`,
		);
	}
	for (const ch of ['a', 'Z', '0', '9', '_', '-', '.', '%']) {
		assert.equal(
			mod.isSeparator(ch.charCodeAt(0)),
			false,
			`expected non-separator: ${ch}`,
		);
	}
	assert.equal(mod.isSeparator(0x00e9), false);
});
