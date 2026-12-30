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

const ruleMod = await loadTsModule('src/extensions/dnr/indexRule.ts');

test('dnr indexRule methodBit, isSafeAction, indexPriority, and header validators', () => {
	assert.equal(ruleMod.methodBit(true, 'GET'), ruleMod.METHOD_GET);
	assert.equal(ruleMod.methodBit(true, 'post'), ruleMod.METHOD_POST);
	assert.equal(ruleMod.methodBit(true, 'BREW'), ruleMod.METHOD_OTHER_HTTP);
	assert.equal(ruleMod.methodBit(false, 'GET'), ruleMod.METHOD_NON_HTTP);

	assert.equal(ruleMod.isSafeAction('block'), true);
	assert.equal(ruleMod.isSafeAction('allow'), true);
	assert.equal(ruleMod.isSafeAction('redirect'), false);

	assert.ok(
		ruleMod.indexPriority(1, 'allow') > ruleMod.indexPriority(1, 'block'),
	);

	assert.equal(ruleMod.isValidHeaderName('X-Custom-Header'), true);
	assert.equal(ruleMod.isValidHeaderName('bad header'), false);
	assert.equal(ruleMod.isValidHeaderValue('ok value'), true);
	assert.equal(ruleMod.isValidHeaderValue('bad\r\nvalue'), false);
	assert.equal(ruleMod.isValidHeaderValue('bad\0value'), false);
});

test('dnr indexRule parseUrl, escapeQueryParam, and indexRule valid/invalid cases', () => {
	assert.equal(
		ruleMod.parseUrl('https://example.com/a')?.href,
		'https://example.com/a',
	);
	assert.equal(ruleMod.parseUrl('not-a-url'), null);
	assert.equal(ruleMod.escapeQueryParam('a b&c=d'), 'a+b%26c%3Dd');

	const ok = ruleMod.indexRule(
		{
			id: 1,
			priority: 2,
			action: { type: 'block' },
			condition: {
				urlFilter: '||ads.example.com/',
				resourceTypes: ['script'],
			},
		},
		{ source: 'static' },
	);
	assert.equal(ok.error, undefined);
	assert.equal(ok.rule?.id, 1);
	assert.equal(ruleMod.isBeforeRequestRule(ok.rule), true);

	const badId = ruleMod.indexRule(
		{
			id: 0,
			action: { type: 'block' },
			condition: { urlFilter: 'ads' },
		},
		{ source: 'static' },
	);
	assert.equal(badId.error, 'ERROR_INVALID_RULE_ID');
});
