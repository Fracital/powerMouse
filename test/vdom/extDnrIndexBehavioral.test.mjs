import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadDnrIndex() {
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
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('compile and match enforce static rulesets, skip disabled ones, and surface warnings/errors', async () => {
	const { compile, match } = await loadDnrIndex();

	const compiled = compile(
		[
			{
				id: 'enabled-set',
				rules: [
					{
						id: 1,
						priority: 1,
						action: { type: 'block' },
						condition: {
							urlFilter: '||ads.example^',
							resourceTypes: ['script'],
						},
					},
					// Invalid schema -> warning, not fatal error.
					{ id: 99, action: { type: 'block' } },
				],
			},
			{
				id: 'disabled-set',
				enabled: false,
				rules: [
					{
						id: 2,
						priority: 1,
						action: { type: 'block' },
						condition: {
							urlFilter: '||keep.example^',
							resourceTypes: ['script'],
						},
					},
				],
			},
		],
		{ extensionId: 'a'.repeat(32) },
	);

	assert.equal(compiled.error, undefined);
	assert.equal(compiled.warnings.length, 1);
	assert.match(compiled.warnings[0], /^enabled-set\.json:/);

	const blocked = match(
		{
			url: 'https://ads.example/tag.js',
			type: 'script',
			initiator: 'https://site.example/',
			method: 'GET',
			tabId: 1,
			frameId: 0,
		},
		compiled,
	);
	assert.equal(blocked.length, 1);
	assert.equal(blocked[0].type, 'block');

	const allowed = match(
		{
			url: 'https://keep.example/app.js',
			type: 'script',
			initiator: 'https://site.example/',
			method: 'GET',
			tabId: 1,
			frameId: 0,
		},
		compiled,
	);
	assert.deepEqual(allowed, []);

	const broken = compile([{ id: 'bad', path: 'bad.json', rules: { nope: 1 } }]);
	assert.match(broken.error, /^bad\.json:/);
});

test('compile and match honor dynamic rules and response header rules', async () => {
	const { compile, match } = await loadDnrIndex();

	const compiled = compile([], {
		extensionId: 'b'.repeat(32),
		dynamic: [
			{
				id: 10,
				priority: 2,
				action: { type: 'upgradeScheme' },
				condition: {
					urlFilter: '||plain.example^',
					resourceTypes: ['main_frame'],
				},
			},
			{
				id: 11,
				priority: 1,
				action: {
					type: 'modifyHeaders',
					responseHeaders: [
						{ header: 'x-test', operation: 'set', value: 'yes' },
					],
				},
				condition: {
					urlFilter: '||hdr.example^',
					resourceTypes: ['xmlhttprequest'],
				},
			},
		],
	});

	const upgraded = match(
		{
			url: 'http://plain.example/',
			type: 'main_frame',
			initiator: 'https://plain.example/',
			method: 'GET',
			tabId: 1,
			frameId: 0,
		},
		compiled,
	);
	assert.equal(upgraded.length, 1);
	assert.equal(upgraded[0].type, 'upgradeScheme');

	const modified = match(
		{
			url: 'https://hdr.example/api',
			type: 'xmlhttprequest',
			initiator: 'https://hdr.example/',
			method: 'GET',
			tabId: 1,
			frameId: 0,
			responseHeaders: [['content-type', 'application/json']],
		},
		compiled,
	);
	assert.equal(modified.length, 1);
	assert.equal(modified[0].type, 'modifyHeaders');
});
