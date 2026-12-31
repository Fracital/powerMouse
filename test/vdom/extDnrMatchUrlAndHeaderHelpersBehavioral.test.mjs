import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadMatchHelpers() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					actionGreater,
					isAllow,
					isMainFrame,
					isThirdParty,
					maxAction,
					parseOrigin,
					topHostOf,
				} from './src/extensions/dnr/match.ts';
				export {
					ELEMENT_MAIN_FRAME,
					ELEMENT_SCRIPT,
				} from './src/extensions/dnr/indexRule.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('parseOrigin, isThirdParty, and topHostOf handle chrome-extension, opaque origins, and private registries', async () => {
	const { isThirdParty, parseOrigin, topHostOf } = await loadMatchHelpers();

	assert.equal(parseOrigin(null), null);
	assert.equal(parseOrigin(undefined), null);
	assert.equal(parseOrigin(''), null);
	assert.equal(parseOrigin('null'), null);
	assert.equal(parseOrigin('data:text/plain,hi'), null);
	assert.equal(parseOrigin('about:blank'), null);
	assert.equal(parseOrigin('not a url'), null);
	assert.equal(
		parseOrigin('https://sub.example.test:8443/p'),
		'sub.example.test',
	);
	assert.equal(
		parseOrigin(
			'chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html',
		),
		'abcdefghijklmnopabcdefghijklmnop',
	);

	assert.equal(isThirdParty('example.test', null), true);
	assert.equal(isThirdParty('', 'example.test'), true);
	assert.equal(isThirdParty('example.test', ''), true);
	assert.equal(isThirdParty('example.test', 'example.test'), false);
	assert.equal(isThirdParty('a.example.test', 'b.example.test'), false);
	assert.equal(isThirdParty('a.example.test', 'other.org'), true);
	assert.equal(isThirdParty('one.github.io', 'two.github.io'), true);

	assert.equal(
		topHostOf({ type: 'main_frame', url: 'https://top.test/page' }),
		'top.test',
	);
	assert.equal(topHostOf({ type: 'main_frame', url: ':::bad:::' }), '');
	assert.equal(
		topHostOf({
			type: 'script',
			url: 'https://cdn.test/a.js',
			topUrl: 'https://top.test/',
			initiator: 'https://frame.test',
		}),
		'top.test',
	);
	assert.equal(
		topHostOf({
			type: 'script',
			url: 'https://cdn.test/a.js',
			topUrl: 'about:blank',
			initiator: 'https://frame.test',
		}),
		'frame.test',
	);
	assert.equal(
		topHostOf({
			type: 'script',
			url: 'https://cdn.test/a.js',
		}),
		'',
	);
});

test('actionGreater, maxAction, isAllow, and isMainFrame follow Chrome priority ordering', async () => {
	const {
		actionGreater,
		ELEMENT_MAIN_FRAME,
		ELEMENT_SCRIPT,
		isAllow,
		isMainFrame,
		maxAction,
	} = await loadMatchHelpers();

	const a1 = { type: 'block', priority: 10, rank: 1, ruleId: 1 };
	const a2 = { type: 'block', priority: 10, rank: 2, ruleId: 1 };
	const a3 = { type: 'allow', priority: 10, rank: 2, ruleId: 5 };
	const a4 = { type: 'allowAllRequests', priority: 20, rank: 0, ruleId: 1 };
	const a3Copy = { type: 'allow', priority: 10, rank: 2, ruleId: 5 };

	assert.equal(actionGreater(a2, a1), true);
	assert.equal(actionGreater(a3, a2), true);
	assert.equal(actionGreater(a4, a3), true);
	assert.equal(actionGreater(a1, a4), false);

	assert.equal(maxAction(null, a1), a1);
	assert.equal(maxAction(a1, null), a1);
	assert.equal(maxAction(null, null), null);
	assert.equal(maxAction(a1, a2), a2);
	assert.equal(maxAction(a4, a3), a4);
	// Ties go to the second argument.
	assert.equal(maxAction(a3, a3Copy), a3Copy);

	assert.equal(isAllow(a3), true);
	assert.equal(isAllow(a4), true);
	assert.equal(isAllow(a1), false);

	assert.equal(isMainFrame(ELEMENT_MAIN_FRAME), true);
	assert.equal(isMainFrame(ELEMENT_SCRIPT), false);
});
