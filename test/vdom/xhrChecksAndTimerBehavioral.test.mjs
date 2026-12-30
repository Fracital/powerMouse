import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('xhrChecks: checkedMethod normalizes standard methods and rejects invalid/forbidden ones', async () => {
	const { checkedMethod } = await bundleAndImport('src/inject/xhrChecks.ts');

	assert.equal(checkedMethod(globalThis, 'GET'), 'GET');
	assert.equal(checkedMethod(globalThis, 'POST'), 'POST');
	assert.equal(checkedMethod(globalThis, 'put'), 'PUT');
	assert.equal(checkedMethod(globalThis, 'DeLeTe'), 'DELETE');
	assert.equal(checkedMethod(globalThis, 'Patch'), 'Patch');

	assert.throws(
		() => checkedMethod(globalThis, 'BAD METHOD'),
		(err) => err.name === 'SyntaxError',
	);
	assert.throws(
		() => checkedMethod(globalThis, 'connect'),
		(err) => err.name === 'SecurityError',
	);
	assert.throws(
		() => checkedMethod(globalThis, 'TRACE'),
		(err) => err.name === 'SecurityError',
	);
	assert.throws(
		() => checkedMethod(globalThis, 'track'),
		(err) => err.name === 'SecurityError',
	);
});

test('xhrChecks: checkedHeader validates args, Latin-1, state, name, value, and trimming', async () => {
	const { checkedHeader, notOpened } = await bundleAndImport(
		'src/inject/xhrChecks.ts',
	);

	assert.deepEqual(checkedHeader(globalThis, ['X-Test', '  hello \t '], true), [
		'X-Test',
		'hello',
	]);
	assert.throws(() => checkedHeader(globalThis, ['X-Test'], true), TypeError);
	assert.throws(
		() => checkedHeader(globalThis, ['X-Test', 'héllo\u0100'], true),
		TypeError,
	);
	assert.throws(
		() => checkedHeader(globalThis, ['X-Test', 'ok'], false),
		(err) => err.name === 'InvalidStateError',
	);
	assert.throws(
		() => checkedHeader(globalThis, ['Bad Header', 'ok'], true),
		(err) => err.name === 'SyntaxError',
	);
	assert.throws(
		() => checkedHeader(globalThis, ['X-Test', 'a\nb'], true),
		(err) => err.name === 'SyntaxError',
	);

	const err = notOpened(globalThis, 'send');
	assert.equal(err.name, 'InvalidStateError');
	assert.match(err.message, /'send'/);
});

test('xhrTimer: armTimeout fires expire and timedOut matches header id strictly', async () => {
	const { armTimeout, timedOut } = await bundleAndImport(
		'src/inject/xhrTimer.ts',
	);
	const { TIMEOUT_HEADER } = await bundleAndImport('src/transport/messages.ts');

	let fired = false;
	const ids = [];
	await new Promise((resolve) => {
		armTimeout(
			5,
			(id) => ids.push(id),
			() => {
				fired = true;
				resolve();
			},
		);
	});
	assert.equal(fired, true);
	assert.ok(ids.length >= 1);

	const hit = new Response('', { headers: { [TIMEOUT_HEADER]: 'req-42' } });
	const miss = new Response('', { headers: { [TIMEOUT_HEADER]: 'req-99' } });
	assert.equal(timedOut(hit, 'req-42'), true);
	assert.equal(timedOut(miss, 'req-42'), false);
	assert.equal(timedOut(new Response(''), 'req-42'), false);
});
