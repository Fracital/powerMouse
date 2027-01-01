import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/vdom/WindowProxy.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { createRestrictedLocationProxy, createRestrictedWindowProxy } =
	await import(
		`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#window-proxy-w763`
	);

function isSecurityError(err) {
	return err?.name === 'SecurityError' && err?.code === 18;
}

test('createRestrictedLocationProxy allows then, href setter, and replace while blocking reads and traps', () => {
	const navigations = [];
	const loc = createRestrictedLocationProxy(
		() => 'https://caller.example',
		() => 'https://target.example',
		(url) => navigations.push(url),
	);

	assert.equal(loc.then, undefined);
	assert.equal('then' in loc, false);
	assert.equal('href' in loc, true);
	assert.equal('replace' in loc, true);
	assert.equal(Object.getPrototypeOf(loc), null);

	loc.href = 'https://target.example/next';
	loc.replace('https://target.example/replaced');
	assert.deepEqual(navigations, [
		'https://target.example/next',
		'https://target.example/replaced',
	]);

	assert.throws(() => loc.href, isSecurityError);
	assert.throws(() => loc.pathname, isSecurityError);
	assert.throws(() => Object.keys(loc), isSecurityError);
	assert.throws(() => delete loc.href, isSecurityError);
	assert.throws(() => {
		loc.pathname = '/x';
	}, isSecurityError);
	assert.throws(() => Object.setPrototypeOf(loc, {}), isSecurityError);
});

test('createRestrictedWindowProxy exposes cross-origin allowlist and throws SecurityError on restricted props', () => {
	const navigations = [];
	let closed = false;
	const win = createRestrictedWindowProxy({
		getCallerOrigin: () => 'https://caller.example',
		getTargetOrigin: () => 'https://target.example',
		getLength: () => 2,
		isClosed: () => closed,
		navigateFn: (url) => navigations.push(url),
	});

	assert.equal(win.self, win);
	assert.equal(win.window, win);
	assert.equal(win.frames, win);
	assert.equal(win.length, 2);
	assert.equal(win.closed, false);
	closed = true;
	assert.equal(win.closed, true);
	assert.equal(win.then, undefined);
	assert.equal(Object.getPrototypeOf(win), null);

	win.location = 'https://target.example/go';
	win.location.replace('https://target.example/go2');
	assert.deepEqual(navigations, [
		'https://target.example/go',
		'https://target.example/go2',
	]);

	assert.throws(() => win.document, isSecurityError);
	assert.throws(() => win.localStorage, isSecurityError);
	assert.throws(() => win.eval, isSecurityError);
	assert.throws(() => Object.keys(win), isSecurityError);
	assert.throws(() => delete win.document, isSecurityError);
});
