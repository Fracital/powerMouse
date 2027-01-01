import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { viewTransitionCall } from './src/inject/dom/viewTransitions.ts';
				export { protocolHandler } from './src/inject/dom/protocolHandlers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-native-errors',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/nativeErrors$/ }, () => ({
						path: 'stub:nativeErrors',
						namespace: 'stub',
					}));
					build.onLoad(
						{ filter: /^stub:nativeErrors$/, namespace: 'stub' },
						() => ({
							contents: `export const withStack = (err) => err;`,
							loader: 'js',
						}),
					);
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('viewTransitionCall skips hazardous frame transitions and respects view-transition-name:none and non-frame docs', async () => {
	const { viewTransitionCall } = await loadModules();

	const skipped = [];
	const rootStyles = {
		'view-transition-name': 'root',
		'overflow-x': 'scroll',
		'overflow-y': 'visible',
	};
	const bodyStyles = {
		'overflow-x': 'visible',
		'overflow-y': 'visible',
	};
	const rootEl = { styles: rootStyles };
	const bodyEl = { styles: bodyStyles };
	let isFrame = true;
	const doc = { view: {}, root: rootEl, body: bodyEl };

	const call = viewTransitionCall({
		defaultViewGet() {
			return this.view;
		},
		documentElementGet() {
			return this.root;
		},
		bodyGet() {
			return this.body;
		},
		getComputedStyle(el) {
			return el.styles;
		},
		getPropertyValue(prop) {
			return this[prop] ?? '';
		},
		NativePromise: Promise,
		promiseResolve: Promise.resolve,
		promiseThen: Promise.prototype.then,
		inFrame: () => isFrame,
		skip: (t) => skipped.push(t),
	});

	const target = (arg) => ({
		id: skipped.length,
		updated: typeof arg === 'function' ? arg() : arg?.update?.(),
	});

	// In-frame root overflow-x:scroll is skipped.
	call(target, doc, [() => 'done']);
	assert.equal(skipped.length, 1);

	// view-transition-name:none is allowed even with overflow:scroll.
	rootStyles['view-transition-name'] = 'none';
	call(target, doc, [() => 'done']);
	assert.equal(skipped.length, 1);

	// Root visible + body overflow-y:scroll is skipped (options object form).
	rootStyles['view-transition-name'] = 'root';
	rootStyles['overflow-x'] = 'visible';
	bodyStyles['overflow-y'] = 'scroll';
	call(target, doc, [{ types: ['nav'], update: () => 'ok' }]);
	assert.equal(skipped.length, 2);

	// Non-frame document is never skipped.
	isFrame = false;
	call(target, doc, [() => 'done']);
	assert.equal(skipped.length, 2);
});

test('protocolHandler accepts allowlisted and web+ schemes with %s and rejects invalid schemes or missing %s', async () => {
	const { protocolHandler } = await loadModules();

	class FakeDOMException extends Error {
		constructor(message, name) {
			super(message);
			this.name = name;
		}
	}
	const win = { DOMException: FakeDOMException };

	assert.equal(
		protocolHandler(win, 'registerProtocolHandler', [
			'mailto',
			'https://mail.example/?to=%s',
		]),
		undefined,
	);
	assert.equal(
		protocolHandler(win, 'registerProtocolHandler', [
			'MAILTO',
			'https://mail.example/?to=%s',
		]),
		undefined,
	);
	assert.equal(
		protocolHandler(win, 'registerProtocolHandler', [
			'web+custom',
			'https://app.example/?u=%s',
		]),
		undefined,
	);

	assert.throws(
		() =>
			protocolHandler(win, 'registerProtocolHandler', [
				'javascript',
				'https://evil.example/?x=%s',
			]),
		(err) => err.name === 'SecurityError',
	);
	assert.throws(
		() =>
			protocolHandler(win, 'registerProtocolHandler', [
				'__proto__',
				'https://evil.example/?x=%s',
			]),
		(err) => err.name === 'SecurityError',
	);
	assert.throws(
		() =>
			protocolHandler(win, 'registerProtocolHandler', [
				'web+123',
				'https://evil.example/?x=%s',
			]),
		(err) => err.name === 'SecurityError',
	);
	assert.throws(
		() =>
			protocolHandler(win, 'registerProtocolHandler', [
				'mailto',
				'https://mail.example/no-placeholder',
			]),
		(err) => err.name === 'SyntaxError',
	);
});
