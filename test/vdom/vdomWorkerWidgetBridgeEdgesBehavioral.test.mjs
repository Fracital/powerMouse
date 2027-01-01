import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWidgetBridge() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/workerWidgetBridge.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('normalizeOrigin, parsePostMessageArgs, and matchesTargetOrigin handle origin edge cases', async () => {
	const { normalizeOrigin, parsePostMessageArgs, matchesTargetOrigin } =
		await loadWidgetBridge();

	assert.equal(normalizeOrigin(''), 'null');
	assert.equal(normalizeOrigin('null'), 'null');
	assert.equal(normalizeOrigin('not a url'), 'null');
	assert.equal(
		normalizeOrigin('https://hcaptcha.com/frame?a=1#b'),
		'https://hcaptcha.com',
	);

	assert.deepEqual(parsePostMessageArgs(undefined), {
		targetOrigin: '*',
		transfer: [],
	});
	assert.deepEqual(parsePostMessageArgs('https://a.test/path', ['p1']), {
		targetOrigin: 'https://a.test',
		transfer: ['p1'],
	});
	assert.deepEqual(parsePostMessageArgs({ transfer: ['t1'] }), {
		targetOrigin: '/',
		transfer: ['t1'],
	});
	assert.throws(() => parsePostMessageArgs(''), SyntaxError);
	assert.throws(() => parsePostMessageArgs(':::bad'), SyntaxError);
	assert.throws(() => parsePostMessageArgs('about:blank'), SyntaxError);
	assert.throws(() => parsePostMessageArgs('data:text/plain,hi'), SyntaxError);

	assert.equal(matchesTargetOrigin('*', 'null', 'null'), true);
	assert.equal(matchesTargetOrigin('/', 'null', 'null'), false);
	assert.equal(
		matchesTargetOrigin('/', 'https://a.test/1', 'https://a.test/2'),
		true,
	);
	assert.equal(
		matchesTargetOrigin('/', 'https://a.test', 'https://b.test'),
		false,
	);
	assert.equal(
		matchesTargetOrigin('https://a.test', 'https://b.test', 'https://a.test'),
		true,
	);
	assert.equal(
		matchesTargetOrigin('https://a.test', 'https://a.test', 'null'),
		false,
	);
});

test('safeCloneWidgetPayload, isWidgetPortLike, and preserveUrlFragment handle fallbacks and hashes', async () => {
	const { safeCloneWidgetPayload, isWidgetPortLike, preserveUrlFragment } =
		await loadWidgetBridge();

	assert.equal(safeCloneWidgetPayload(null), null);
	assert.equal(safeCloneWidgetPayload('hi'), 'hi');
	assert.equal(safeCloneWidgetPayload(42), 42);
	const orig = { nested: [1, 2] };
	const cloned = safeCloneWidgetPayload(orig);
	assert.deepEqual(cloned, orig);
	assert.notEqual(cloned.nested, orig.nested);
	assert.deepEqual(safeCloneWidgetPayload({ a: 1, fn: () => {} }), { a: 1 });
	const circularFn = { fn: () => {} };
	circularFn.self = circularFn;
	assert.equal(safeCloneWidgetPayload(circularFn), '[object Object]');

	assert.equal(isWidgetPortLike(null), false);
	assert.equal(isWidgetPortLike({ postMessage() {} }), false);
	assert.equal(isWidgetPortLike({ postMessage() {}, start() {} }), true);
	assert.equal(isWidgetPortLike({ postMessage() {}, close() {} }), true);
	assert.equal(isWidgetPortLike({ postMessage() {}, onmessage: null }), true);

	assert.equal(
		preserveUrlFragment(
			'https://newassets.hcaptcha.com/h.html#frame=checkbox',
			'https://newassets.hcaptcha.com/h.html',
		),
		'https://newassets.hcaptcha.com/h.html#frame=checkbox',
	);
	assert.equal(
		preserveUrlFragment('https://a.test/f#req', 'https://a.test/f#'),
		'https://a.test/f#req',
	);
	assert.equal(
		preserveUrlFragment('https://a.test/f#req', 'https://a.test/f#final'),
		'https://a.test/f#final',
	);
	assert.equal(
		preserveUrlFragment('  https://a.test/#h  ', ''),
		'https://a.test/#h',
	);
	assert.equal(
		preserveUrlFragment('', '  https://a.test/x  '),
		'https://a.test/x',
	);
});
