import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWindowProxy() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/WindowProxy.ts')],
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

test('createSecurityError and createRestrictedLocationProxy enforce WHATWG cross-origin rules', async () => {
	const { createSecurityError, createRestrictedLocationProxy } =
		await loadWindowProxy();

	const err = createSecurityError('https://a.test', 'https://b.test', 'href');
	assert.equal(err.name, 'SecurityError');
	assert.equal(err.code, 18);
	assert.match(err.message, /https:\/\/a\.test/);

	const navigated = [];
	const loc = createRestrictedLocationProxy(
		() => 'https://a.test',
		() => 'https://b.test',
		(url) => navigated.push(url),
	);

	assert.equal(loc.then, undefined);
	loc.href = 'https://b.test/next';
	loc.replace('https://b.test/replaced');
	assert.deepEqual(navigated, [
		'https://b.test/next',
		'https://b.test/replaced',
	]);

	assert.throws(() => loc.href, { name: 'SecurityError' });
	assert.throws(() => loc.origin, { name: 'SecurityError' });
	assert.throws(() => Object.keys(loc), { name: 'SecurityError' });
	assert.throws(() => Object.setPrototypeOf(loc, null), {
		name: 'SecurityError',
	});
	assert.throws(() => delete loc.href, { name: 'SecurityError' });
});

test('createRestrictedWindowProxy enforces cross-origin allowlist and transitions dynamically to same-origin', async () => {
	const { createRestrictedWindowProxy } = await loadWindowProxy();

	let sameOrigin = false;
	const navigated = [];
	const posted = [];
	let focused = 0;
	let blurred = 0;
	let closed = 0;
	const liveWin = { secret: 'shared', custom: 1 };

	const proxy = createRestrictedWindowProxy({
		getCallerOrigin: () => 'https://a.test',
		getTargetOrigin: () => (sameOrigin ? 'https://a.test' : 'https://b.test'),
		isSameOrigin: () => sameOrigin,
		getSameOriginWindow: () => liveWin,
		getParent: () => null,
		getTop: () => proxy,
		getOpener: () => null,
		getLength: () => 2,
		isClosed: () => false,
		navigateFn: (url) => navigated.push(url),
		postMessageFn: (msg, origin) => posted.push({ msg, origin }),
		focusFn: () => {
			focused++;
		},
		blurFn: () => {
			blurred++;
		},
		closeFn: () => {
			closed++;
		},
	});

	assert.equal(proxy.window, proxy);
	assert.equal(proxy.self, proxy);
	assert.equal(proxy.frames, proxy);
	assert.equal(proxy.top, proxy);
	assert.equal(proxy.parent, null);
	assert.equal(proxy.opener, null);
	assert.equal(proxy.length, 2);
	assert.equal(proxy.closed, false);

	proxy.postMessage('hi', 'https://b.test');
	proxy.focus();
	proxy.blur();
	proxy.close();
	assert.deepEqual(posted, [{ msg: 'hi', origin: 'https://b.test' }]);
	assert.equal(focused, 1);
	assert.equal(blurred, 1);
	assert.equal(closed, 1);

	proxy.location = 'https://b.test/go';
	assert.deepEqual(navigated, ['https://b.test/go']);

	assert.throws(() => proxy.secret, { name: 'SecurityError' });
	assert.throws(() => proxy.document, { name: 'SecurityError' });
	assert.throws(
		() => {
			proxy.custom = 99;
		},
		{ name: 'SecurityError' },
	);

	// Dynamically becoming same-origin delegates to liveWin.
	sameOrigin = true;
	assert.equal(proxy.secret, 'shared');
	proxy.custom = 99;
	assert.equal(liveWin.custom, 99);
});
