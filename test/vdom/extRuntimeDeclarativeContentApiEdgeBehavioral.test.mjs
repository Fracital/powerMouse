import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { declarativeContentApi } from './src/extensions/runtime/api.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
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

test('declarativeContentApi builds typed rule objects, handles overloaded remove/get, and forwards hub errors', async () => {
	const { declarativeContentApi, useNatives } = await loadApi();
	useNatives({ Promise, JSON, Error, Reflect });

	const hubCalls = [];
	const listenerErrors = [];
	let failNext = false;
	const ctx = {
		event: () => ({ api: { addListener() {} } }),
		hub: async (...args) => {
			hubCalls.push(args);
			if (failNext) {
				failNext = false;
				throw new Error('hub down');
			}
			return [{ id: 'r1' }];
		},
		listenerError: (err) => listenerErrors.push(err),
	};

	const dc = declarativeContentApi(ctx);
	const matcher = new dc.PageStateMatcher({
		pageUrl: { hostEquals: 'a.test' },
	});
	assert.equal(matcher instanceof dc.PageStateMatcher, true);
	assert.deepEqual(
		{ ...matcher },
		{
			pageUrl: { hostEquals: 'a.test' },
			instanceType: 'declarativeContent.PageStateMatcher',
		},
	);
	assert.equal(
		new dc.ShowAction().instanceType,
		'declarativeContent.ShowAction',
	);
	assert.equal(
		new dc.ShowPageAction().instanceType,
		'declarativeContent.ShowPageAction',
	);
	assert.equal(new dc.SetIcon().instanceType, 'declarativeContent.SetIcon');
	assert.equal(
		new dc.RequestContentScript().instanceType,
		'declarativeContent.RequestContentScript',
	);

	// addRules / getRules / removeRules overloaded signatures.
	const added = await new Promise((resolve) =>
		dc.onPageChanged.addRules(
			[{ conditions: [matcher], actions: [new dc.ShowAction()] }],
			resolve,
		),
	);
	assert.deepEqual(added, [{ id: 'r1' }]);

	await new Promise((resolve) => dc.onPageChanged.getRules(resolve));
	await new Promise((resolve) => dc.onPageChanged.getRules(['r1'], resolve));
	await new Promise((resolve) => dc.onPageChanged.removeRules(resolve));
	await new Promise((resolve) => dc.onPageChanged.removeRules(['r1'], resolve));

	assert.deepEqual(
		hubCalls.map((c) => [c[0], c[1], c[2]]),
		[
			[
				'content.rules',
				'add',
				[
					{
						conditions: [
							{
								pageUrl: { hostEquals: 'a.test' },
								instanceType: 'declarativeContent.PageStateMatcher',
							},
						],
						actions: [{ instanceType: 'declarativeContent.ShowAction' }],
					},
				],
			],
			['content.rules', 'get', null],
			['content.rules', 'get', ['r1']],
			['content.rules', 'remove', null],
			['content.rules', 'remove', ['r1']],
		],
	);

	// Hub rejection forwards to ctx.listenerError.
	failNext = true;
	dc.onPageChanged.removeRules();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(listenerErrors.length, 1);
	assert.equal(listenerErrors[0].message, 'hub down');
});
