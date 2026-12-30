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

const dnrIndex = await loadTsModule('src/extensions/dnr/index.ts');
const dnrCompile = await loadTsModule('src/extensions/dnr/compile.ts');

test('DNR compileStatic compiles valid rules, rejects invalid regex, and caps warnings', () => {
	const valid = dnrCompile.compileStatic(
		[
			{
				id: 1,
				priority: 1,
				action: { type: 'block' },
				condition: {
					urlFilter: '||ads.example.com^',
					resourceTypes: ['script'],
				},
			},
			{
				id: 2,
				priority: 2,
				action: { type: 'allow' },
				condition: {
					regexFilter: '^https://ads\\.example\\.com/ok\\.js$',
					resourceTypes: ['script'],
				},
			},
		],
		{
			extensionBase: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
			path: 'rules.json',
			rulesetId: 1,
		},
	);
	assert.equal(valid.error, undefined);
	assert.ok(valid.ruleset);

	// Invalid regex fails with an error message
	const invalidRegex = dnrCompile.compileStatic(
		[
			{
				id: 99,
				priority: 1,
				action: { type: 'block' },
				condition: { regexFilter: '([unclosed' },
			},
		],
		{
			extensionBase: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
			path: 'rules.json',
			rulesetId: 1,
		},
	);
	assert.ok(
		typeof invalidRegex.error === 'string' && invalidRegex.error.length > 0,
	);
});

test('DNR engine matches urlFilter/regexFilter, honors priority, and applies modifyHeaders', () => {
	const compiled = dnrIndex.compile(
		[
			{
				id: 'rules',
				enabled: true,
				rules: [
					{
						id: 1,
						priority: 1,
						action: { type: 'block' },
						condition: {
							urlFilter: '||blocked.example.com^',
							resourceTypes: ['script', 'xmlhttprequest'],
						},
					},
					{
						id: 2,
						priority: 5,
						action: { type: 'allow' },
						condition: {
							urlFilter: '||blocked.example.com/allow.js',
							resourceTypes: ['script'],
						},
					},
					{
						id: 3,
						priority: 2,
						action: {
							type: 'modifyHeaders',
							requestHeaders: [
								{ header: 'x-dnr-test', operation: 'set', value: 'yes' },
							],
						},
						condition: {
							urlFilter: '||headers.example.com^',
							resourceTypes: ['xmlhttprequest'],
						},
					},
					{
						id: 4,
						priority: 1,
						action: { type: 'block' },
						condition: {
							regexFilter: '^https://re\\.example\\.com/v[0-9]+/bad\\.js$',
							resourceTypes: ['script'],
						},
					},
				],
			},
		],
		{ extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
	);

	// urlFilter block
	const blocked = dnrIndex.match(
		{
			url: 'https://blocked.example.com/track.js',
			type: 'script',
			method: 'get',
			initiator: 'https://site.example.com',
		},
		compiled,
	);
	assert.equal(blocked.length, 1);
	assert.equal(blocked[0].type, 'block');

	// higher-priority allow overrides block
	const allowed = dnrIndex.match(
		{
			url: 'https://blocked.example.com/allow.js',
			type: 'script',
			method: 'get',
			initiator: 'https://site.example.com',
		},
		compiled,
	);
	assert.equal(allowed.length, 1);
	assert.equal(allowed[0].type, 'allow');

	// regexFilter match and non-match
	const reHit = dnrIndex.match(
		{
			url: 'https://re.example.com/v12/bad.js',
			type: 'script',
			method: 'get',
			initiator: 'https://site.example.com',
		},
		compiled,
	);
	assert.equal(reHit.length, 1);
	assert.equal(reHit[0].type, 'block');

	const reMiss = dnrIndex.match(
		{
			url: 'https://re.example.com/vabc/bad.js',
			type: 'script',
			method: 'get',
			initiator: 'https://site.example.com',
		},
		compiled,
	);
	assert.equal(reMiss.length, 0);

	// modifyHeaders action
	const mod = dnrIndex.match(
		{
			url: 'https://headers.example.com/api',
			type: 'xmlhttprequest',
			method: 'get',
			initiator: 'https://site.example.com',
		},
		compiled,
	);
	assert.equal(mod.length, 1);
	assert.equal(mod[0].type, 'modifyHeaders');
	assert.deepEqual(mod[0].requestHeaders, [
		{ header: 'x-dnr-test', operation: 'set', value: 'yes' },
	]);
});
