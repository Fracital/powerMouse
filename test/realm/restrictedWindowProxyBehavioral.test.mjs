import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				createSecurityError,
				createRestrictedWindowProxy,
			} from './src/vdom/WindowProxy.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { createSecurityError, createRestrictedWindowProxy } = mod;

describe('src/vdom/WindowProxy.ts restricted window proxy behavioral', () => {
	test('createSecurityError returns SecurityError DOMException with code 18', () => {
		const err = createSecurityError(
			'https://a.test',
			'https://b.test',
			'document',
		);
		assert.equal(err.name, 'SecurityError');
		assert.equal(err.code, 18);
		assert.match(err.message, /https:\/\/a\.test/);
	});

	test('createRestrictedWindowProxy enforces cross-origin restrictions and switches dynamically to same-origin', () => {
		let callerOrigin = 'https://a.test';
		const targetOrigin = 'https://b.test';
		const navigated = [];
		const posted = [];
		const calls = [];
		const sameOriginWin = {
			secret: 'visible-when-same-origin',
			blur() {
				calls.push('blur');
			},
			close() {
				calls.push('close');
			},
			focus() {
				calls.push('focus');
			},
		};

		const proxy = createRestrictedWindowProxy({
			getCallerOrigin: () => callerOrigin,
			getTargetOrigin: () => targetOrigin,
			getSameOriginWindow: () => sameOriginWin,
			getLength: () => 2,
			isClosed: () => false,
			navigateFn: (url) => navigated.push(url),
			postMessageFn: (msg, origin) => posted.push([msg, origin]),
			blurFn: () => calls.push('xo-blur'),
			closeFn: () => calls.push('xo-close'),
			focusFn: () => calls.push('xo-focus'),
		});

		assert.equal(proxy.window, proxy);
		assert.equal(proxy.self, proxy);
		assert.equal(proxy.frames, proxy);
		assert.equal(proxy.length, 2);
		assert.equal(proxy.closed, false);
		assert.equal(proxy.opener, null);
		assert.equal(proxy.then, undefined);

		proxy.location = 'https://c.test/next';
		assert.deepEqual(navigated, ['https://c.test/next']);

		proxy.postMessage({ ok: true }, 'https://b.test');
		assert.deepEqual(posted, [[{ ok: true }, 'https://b.test']]);

		proxy.blur();
		proxy.close();
		proxy.focus();
		assert.deepEqual(calls, ['xo-blur', 'xo-close', 'xo-focus']);

		for (const op of [
			() => proxy.document,
			() => {
				proxy.foo = 1;
			},
			() => Object.keys(proxy),
			() => delete proxy.length,
			() => Object.defineProperty(proxy, 'x', { value: 1 }),
		]) {
			assert.throws(
				op,
				(err) => err.name === 'SecurityError' && err.code === 18,
			);
		}

		callerOrigin = 'https://b.test';
		assert.equal(proxy.secret, 'visible-when-same-origin');
		proxy.blur();
		proxy.close();
		proxy.focus();
		assert.deepEqual(calls, [
			'xo-blur',
			'xo-close',
			'xo-focus',
			'blur',
			'close',
			'focus',
		]);
	});
});
