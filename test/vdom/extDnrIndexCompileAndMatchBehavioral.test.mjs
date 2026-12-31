import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { compile, match } from './src/extensions/dnr/index.ts';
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

test('dnr index compile and match respect enabled rulesets, priorities, allow rules, and responseHeaders stage', () => {
	const compiled = mod.compile(
		[
			{
				id: 'enabled-set',
				enabled: true,
				rules: [
					{
						id: 1,
						priority: 1,
						action: { type: 'block' },
						condition: { urlFilter: '||ads.example^' },
					},
					{
						id: 2,
						priority: 2,
						action: { type: 'allow' },
						condition: { urlFilter: '||ads.example/allowed' },
					},
					{
						id: 3,
						priority: 1,
						action: { type: 'block' },
						condition: {
							urlFilter: '||cdn.example/',
							responseHeaders: [{ header: 'x-block', values: ['1'] }],
						},
					},
				],
			},
			{
				id: 'disabled-set',
				enabled: false,
				rules: [
					{
						id: 4,
						priority: 10,
						action: { type: 'block' },
						condition: { urlFilter: '||ok.example^' },
					},
				],
			},
		],
		{
			extensionId: 'ext-1',
			dynamic: [
				{
					id: 5,
					priority: 3,
					action: {
						type: 'redirect',
						redirect: { url: 'https://safe.example/' },
					},
					condition: {
						urlFilter: '||redir.example^',
						resourceTypes: ['main_frame'],
					},
				},
			],
		},
	);

	assert.equal(compiled.error, undefined);
	assert.equal(compiled.rulesets.length, 2);

	const blocked = mod.match(
		{ url: 'https://ads.example/banner.js', type: 'script' },
		compiled,
	);
	assert.equal(blocked.length, 1);
	assert.equal(blocked[0].type, 'block');

	const allowed = mod.match(
		{ url: 'https://ads.example/allowed.js', type: 'script' },
		compiled,
	);
	assert.equal(allowed.length, 1);
	assert.equal(allowed[0].type, 'allow');

	const disabled = mod.match(
		{ url: 'https://ok.example/index.js', type: 'script' },
		compiled,
	);
	assert.equal(disabled.length, 0);

	const redirected = mod.match(
		{ url: 'https://redir.example/go', type: 'main_frame' },
		compiled,
	);
	assert.equal(redirected.length, 1);
	assert.equal(redirected[0].type, 'redirect');

	const headerPass = mod.match(
		{
			url: 'https://cdn.example/a.js',
			type: 'script',
			responseHeaders: [['x-block', '0']],
		},
		compiled,
	);
	assert.equal(headerPass.length, 0);

	const headerBlocked = mod.match(
		{
			url: 'https://cdn.example/a.js',
			type: 'script',
			responseHeaders: [['x-block', '1']],
		},
		compiled,
	);
	assert.equal(headerBlocked.length, 1);
	assert.equal(headerBlocked[0].type, 'block');
});
