import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					normalizeOrigin,
					parsePostMessageArgs,
					matchesTargetOrigin,
					safeCloneWidgetPayload,
					isWidgetPortLike,
					preserveUrlFragment,
				} from './src/vdom/workerWidgetBridge.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('workerWidgetBridge normalizes origins, parses postMessage args, and checks targetOrigin', async () => {
	const { normalizeOrigin, parsePostMessageArgs, matchesTargetOrigin } =
		await loadModule();

	assert.equal(normalizeOrigin(''), 'null');
	assert.equal(normalizeOrigin('null'), 'null');
	assert.equal(normalizeOrigin('not a url'), 'null');
	assert.equal(
		normalizeOrigin('https://example.test:8443/path?x=1#h'),
		'https://example.test:8443',
	);

	// parsePostMessageArgs
	assert.deepEqual(parsePostMessageArgs(undefined), {
		targetOrigin: '*',
		transfer: [],
	});
	assert.deepEqual(parsePostMessageArgs('https://a.test/page', ['p1']), {
		targetOrigin: 'https://a.test',
		transfer: ['p1'],
	});
	assert.deepEqual(parsePostMessageArgs({ transfer: ['p2'] }), {
		targetOrigin: '/',
		transfer: ['p2'],
	});
	assert.throws(
		() => parsePostMessageArgs(''),
		(err) => err instanceof SyntaxError,
	);
	assert.throws(
		() => parsePostMessageArgs('bad-origin'),
		(err) => err instanceof SyntaxError,
	);

	// matchesTargetOrigin
	assert.equal(matchesTargetOrigin('*', 'https://a.test', 'null'), true);
	assert.equal(
		matchesTargetOrigin('/', 'https://a.test', 'https://a.test/sub'),
		true,
	);
	assert.equal(
		matchesTargetOrigin('/', 'https://a.test', 'https://b.test'),
		false,
	);
	assert.equal(matchesTargetOrigin('/', 'https://a.test', 'null'), false);
	assert.equal(
		matchesTargetOrigin('https://b.test', 'https://a.test', 'https://b.test'),
		true,
	);
});

test('workerWidgetBridge clones payloads, detects port-like objects, and preserves URL fragments', async () => {
	const { safeCloneWidgetPayload, isWidgetPortLike, preserveUrlFragment } =
		await loadModule();

	assert.equal(safeCloneWidgetPayload(null), null);
	assert.equal(safeCloneWidgetPayload('hi'), 'hi');
	const nested = { a: 1, b: [2, 3] };
	const cloned = safeCloneWidgetPayload(nested);
	assert.deepEqual(cloned, nested);
	assert.notEqual(cloned, nested);

	assert.equal(isWidgetPortLike(null), false);
	assert.equal(isWidgetPortLike({}), false);
	assert.equal(isWidgetPortLike({ postMessage() {}, close() {} }), true);
	assert.equal(isWidgetPortLike({ postMessage() {}, onmessage: null }), true);

	assert.equal(
		preserveUrlFragment(
			'https://hcaptcha.com/frame.html#frame=checkbox&id=1',
			'https://hcaptcha.com/frame.html',
		),
		'https://hcaptcha.com/frame.html#frame=checkbox&id=1',
	);
	assert.equal(
		preserveUrlFragment(
			'https://hcaptcha.com/frame.html#req',
			'https://hcaptcha.com/frame.html#server',
		),
		'https://hcaptcha.com/frame.html#server',
	);
	assert.equal(
		preserveUrlFragment(
			'https://hcaptcha.com/frame.html#req',
			'https://hcaptcha.com/frame.html#',
		),
		'https://hcaptcha.com/frame.html#req',
	);
});
