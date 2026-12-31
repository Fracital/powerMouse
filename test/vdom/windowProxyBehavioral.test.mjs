import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					createSecurityError,
					createRestrictedLocationProxy,
					createRestrictedWindowProxy,
				} from './src/vdom/WindowProxy.ts';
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

const isSecurityError = (err) =>
	err?.name === 'SecurityError' && err?.code === 18;

test('createSecurityError and createRestrictedLocationProxy enforce WHATWG cross-origin rules', async () => {
	const { createSecurityError, createRestrictedLocationProxy } =
		await loadModule();

	const err = createSecurityError('https://a.test', 'https://b.test', 'href');
	assert.equal(isSecurityError(err), true);
	assert.match(err.message, /https:\/\/a\.test/);

	const navigated = [];
	const loc = createRestrictedLocationProxy(
		() => 'https://a.test',
		() => 'https://b.test',
		(url) => navigated.push(url),
	);

	// Allowed writes / safe promise-check
	assert.equal(loc.then, undefined);
	loc.href = 'https://c.test/1';
	loc.replace('https://c.test/2');
	assert.deepEqual(navigated, ['https://c.test/1', 'https://c.test/2']);

	// `in` operator and descriptors
	assert.equal('href' in loc, true);
	assert.equal('replace' in loc, true);
	assert.equal('then' in loc, false);
	assert.throws(() => 'origin' in loc, isSecurityError);
	const hrefDesc = Object.getOwnPropertyDescriptor(loc, 'href');
	assert.equal(hrefDesc.get, undefined);
	assert.equal(typeof hrefDesc.set, 'function');
	assert.equal(Object.getPrototypeOf(loc), null);

	// Forbidden reads / writes / introspection throw SecurityError
	assert.throws(() => loc.href, isSecurityError);
	assert.throws(() => loc.origin, isSecurityError);
	assert.throws(() => {
		loc.pathname = '/x';
	}, isSecurityError);
	assert.throws(() => Object.keys(loc), isSecurityError);
});

test('createRestrictedWindowProxy gates cross-origin access and delegates dynamically when same-origin', async () => {
	const { createRestrictedWindowProxy } = await loadModule();

	let targetOrigin = 'https://b.test';
	const calls = [];
	const sameOriginDoc = { title: 'same' };
	const sameOriginTarget = {
		document: sameOriginDoc,
		custom: 'ok',
		focus: () => calls.push('view-focus'),
		blur: () => calls.push('view-blur'),
		close: () => calls.push('view-close'),
	};

	const win = createRestrictedWindowProxy({
		getCallerOrigin: () => 'https://a.test',
		getTargetOrigin: () => targetOrigin,
		sameOriginTarget,
		getParent: () => 'parent-win',
		getTop: () => 'top-win',
		getOpener: () => 'opener-win',
		getLength: () => 2,
		isClosed: () => false,
		navigateFn: (url) => calls.push(['nav', url]),
		focusFn: () => calls.push('x-focus'),
		blurFn: () => calls.push('x-blur'),
		closeFn: () => calls.push('x-close'),
		postMessageFn: (msg, origin) => calls.push(['pm', msg, origin]),
	});

	// Cross-origin mode
	assert.equal(win.window, win);
	assert.equal(win.self, win);
	assert.equal(win.frames, win);
	assert.equal(win.parent, 'parent-win');
	assert.equal(win.top, 'top-win');
	assert.equal(win.opener, 'opener-win');
	assert.equal(win.length, 2);
	assert.equal(win.closed, false);

	win.focus();
	win.blur();
	win.close();
	win.postMessage('hi', '*');
	win.location.replace('https://next.test/');
	assert.deepEqual(calls, [
		'x-focus',
		'x-blur',
		'x-close',
		['pm', 'hi', '*'],
		['nav', 'https://next.test/'],
	]);

	assert.throws(() => win.document, isSecurityError);
	assert.throws(() => win.custom, isSecurityError);
	assert.throws(() => win.location.href, isSecurityError);

	// Flip dynamically to same-origin
	calls.length = 0;
	targetOrigin = 'https://a.test';
	assert.equal(win.document, sameOriginDoc);
	assert.equal(win.custom, 'ok');
	win.focus();
	win.blur();
	win.close();
	assert.deepEqual(calls, ['view-focus', 'view-blur', 'view-close']);
});
