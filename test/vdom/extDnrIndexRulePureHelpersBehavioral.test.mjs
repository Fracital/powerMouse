import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					METHOD_GET,
					METHOD_NON_HTTP,
					METHOD_OTHER_HTTP,
					METHOD_POST,
					escapeQueryParam,
					indexPriority,
					indexRule,
					isBeforeRequestRule,
					isSafeAction,
					methodBit,
					parseUrl,
				} from './src/extensions/dnr/indexRule.ts';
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

test('methodBit, isSafeAction, and indexPriority match Chrome bit encodings and wrap rules', () => {
	assert.equal(mod.methodBit(false, 'GET'), mod.METHOD_NON_HTTP);
	assert.equal(mod.methodBit(true, undefined), mod.METHOD_GET);
	assert.equal(mod.methodBit(true, 'POST'), mod.METHOD_POST);
	assert.equal(mod.methodBit(true, 'other'), mod.METHOD_OTHER_HTTP);
	assert.equal(mod.methodBit(true, 'PROPFIND'), mod.METHOD_OTHER_HTTP);

	assert.equal(mod.isSafeAction('block'), true);
	assert.equal(mod.isSafeAction('allow'), true);
	assert.equal(mod.isSafeAction('allowAllRequests'), true);
	assert.equal(mod.isSafeAction('upgradeScheme'), true);
	assert.equal(mod.isSafeAction('redirect'), false);
	assert.equal(mod.isSafeAction('modifyHeaders'), false);

	assert.equal(
		mod.indexPriority(2, 'allow') > mod.indexPriority(2, 'block'),
		true,
	);
	assert.equal(
		mod.indexPriority(2, 'block') > mod.indexPriority(2, 'redirect'),
		true,
	);
	// 32-bit shift wraps priorities from 2^24.
	assert.equal(mod.indexPriority(1 << 24, 'block'), 3);
});

test('parseUrl, escapeQueryParam, and isBeforeRequestRule cover edge inputs', () => {
	assert.equal(mod.parseUrl('https://example.com/a')?.hostname, 'example.com');
	assert.equal(mod.parseUrl('not a url'), null);

	assert.equal(mod.escapeQueryParam('hello world!'), 'hello+world!');
	assert.equal(mod.escapeQueryParam('a&b=c'), 'a%26b%3Dc');
	assert.equal(mod.escapeQueryParam('bad\ud800pair'), 'bad%EF%BF%BDpair');

	const ctx = { extensionBase: `chrome-extension://${'a'.repeat(32)}/` };
	const before = mod.indexRule(
		{
			id: 1,
			action: { type: 'block' },
			condition: { urlFilter: '||a.test^' },
		},
		ctx,
	);
	assert.equal(before.ok, true);
	assert.equal(mod.isBeforeRequestRule(before.rule), true);

	const after = mod.indexRule(
		{
			id: 2,
			action: { type: 'block' },
			condition: {
				urlFilter: '||a.test^',
				responseHeaders: [{ header: 'x-test' }],
			},
		},
		ctx,
	);
	assert.equal(after.ok, true);
	assert.equal(mod.isBeforeRequestRule(after.rule), false);
});
