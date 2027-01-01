import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const matchMod = await loadModule('src/extensions/dnr/match.ts');
const actionsMod = await loadModule('src/extensions/dnr/actions.ts');
const indexRuleMod = await loadModule('src/extensions/dnr/indexRule.ts');

describe('src/extensions/dnr/actions', () => {
	test('upgradeUrl upgrades http and ftp to https and skips https', () => {
		assert.equal(
			actionsMod.upgradeUrl(new URL('http://example.com/a?x=1#h')),
			'https://example.com/a?x=1#h',
		);
		assert.equal(
			actionsMod.upgradeUrl(new URL('ftp://files.example/item')),
			'https://files.example/item',
		);
		assert.equal(actionsMod.upgradeUrl(new URL('https://example.com/a')), null);
	});

	test('modifiedQuery and transformUrl rewrite query, path, scheme, and fragment', () => {
		assert.equal(
			actionsMod.modifiedQuery('a=1&b=2', {
				removeParams: ['a'],
				addOrReplaceParams: [
					{ key: 'b', value: '9' },
					{ key: 'c', value: '3' },
					{ key: 'd', value: '4', replaceOnly: true },
				],
			}),
			'b=9&c=3',
		);
		assert.equal(actionsMod.modifiedQuery('a=1', {}), null);

		const transformed = actionsMod.transformUrl(
			new URL('http://old.example:8080/p?keep=1&drop=2#frag'),
			{
				scheme: 'https',
				host: '2001:db8::1',
				clearPort: true,
				path: 'new path?x#y',
				clearFragment: true,
			},
		);
		assert.equal(
			transformed,
			'https://[2001:db8::1]/new%20path%3Fx%23y?keep=1&drop=2',
		);
	});

	test('applyResponseHeaders handles set, remove, append, conflicts, and hidden headers', () => {
		const orig = [
			['X-Keep', '1'],
			['x-drop', 'old'],
			['X-Set', 'before'],
			['X-Append', 'a'],
			['Set-Cookie', 'secret=1'],
		];
		const res = actionsMod.applyResponseHeaders(
			orig,
			[
				{
					type: 'modifyHeaders',
					extensionId: 'ext-1',
					rulesetId: 'r1',
					ruleId: 1,
					priority: 2,
					responseHeaders: [
						{ header: 'x-drop', operation: 'remove' },
						{ header: 'x-set', operation: 'set', value: 'after' },
						{ header: 'x-append', operation: 'append', value: 'b' },
						{ header: 'set-cookie', operation: 'remove' },
					],
				},
				{
					type: 'modifyHeaders',
					extensionId: 'ext-2',
					rulesetId: 'r2',
					ruleId: 2,
					priority: 1,
					responseHeaders: [
						{ header: 'x-set', operation: 'set', value: 'conflict' },
						{ header: 'x-append', operation: 'append', value: 'c' },
					],
				},
			],
			(header) => header === 'set-cookie',
		);
		assert.equal(res.applied.length, 2);
		assert.deepEqual(res.lines, [
			['X-Keep', '1'],
			['X-Append', 'a'],
			['Set-Cookie', 'secret=1'],
			['x-set', 'after'],
			['x-append', 'b'],
			['x-append', 'c'],
		]);
	});
});

describe('src/extensions/dnr/match', () => {
	test('parseOrigin and isThirdParty handle standard, extension, opaque, and same-site hosts', () => {
		assert.equal(
			matchMod.parseOrigin('https://app.example/path'),
			'app.example',
		);
		assert.equal(
			matchMod.parseOrigin('chrome-extension://abcdef123/page.html'),
			'abcdef123',
		);
		assert.equal(matchMod.parseOrigin('null'), null);
		assert.equal(matchMod.parseOrigin('data:text/html,hi'), null);
		assert.equal(matchMod.parseOrigin(undefined), null);

		assert.equal(matchMod.isThirdParty('app.example', 'app.example'), false);
		assert.equal(
			matchMod.isThirdParty('cdn.example.com', 'www.example.com'),
			false,
		);
		assert.equal(
			matchMod.isThirdParty('ads.other.com', 'www.example.com'),
			true,
		);
		assert.equal(matchMod.isThirdParty('www.example.com', null), true);
	});

	test('ExtensionMatcher orders block and allow rules by priority', () => {
		const matcher = new matchMod.ExtensionMatcher('ext-a', 1);
		const allTypes =
			indexRuleMod.ELEMENT_TYPES.script |
			indexRuleMod.ELEMENT_TYPES.xmlhttprequest;
		const allParties = indexRuleMod.PARTY_FIRST | indexRuleMod.PARTY_THIRD;
		matcher.addOrUpdate([
			{
				id: 'static-1',
				rank: 1,
				rules: [
					{
						id: 1,
						priority: 1,
						action: 'block',
						pattern: 'ads.example/tracker.js',
						left: 0,
						right: 0,
						elementTypes: allTypes,
						methods: 0xffff,
						party: allParties,
					},
					{
						id: 2,
						priority: 5,
						action: 'allow',
						pattern: 'ads.example/tracker.js',
						left: 0,
						right: 0,
						elementTypes: allTypes,
						methods: 0xffff,
						party: allParties,
					},
				],
			},
		]);
		const p = new matchMod.Params({
			url: 'https://ads.example/tracker.js',
			initiator: 'https://news.example',
			type: 'script',
			method: 'GET',
			topHost: 'news.example',
		});
		const out = matcher.getAction(p, matchMod.STAGE_BEFORE_REQUEST, 'allowed');
		assert.equal(out.withheld, false);
		assert.equal(out.action?.type, 'allow');
		assert.equal(out.action?.ruleId, 2);
	});
});
