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
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
	);
}

const isSecurityError = (err) =>
	err?.name === 'SecurityError' && err?.code === 18;

test('opaque null origins stay isolated even when both report null', async () => {
	const { createRestrictedWindowProxy } = await loadModule();
	const win = createRestrictedWindowProxy({
		getCallerOrigin: () => 'null',
		getTargetOrigin: () => 'null',
		sameOriginTarget: { secret: 'hidden' },
		navigateFn: () => {},
	});

	assert.throws(() => win.secret, isSecurityError);
	assert.throws(() => win.document, isSecurityError);
	assert.equal(win.window, win);
});

test('getSameOriginWindow, isSameOrigin, named/indexed children, and postMessage options work per spec', async () => {
	const { createRestrictedWindowProxy } = await loadModule();
	let allow = false;
	const posted = [];
	const navigated = [];
	const liveWin = {
		document: { title: 'live' },
		answer: 42,
	};

	const win = createRestrictedWindowProxy({
		getCallerOrigin: () => 'https://a.test',
		getTargetOrigin: () => 'https://b.test',
		isSameOrigin: () => allow,
		getSameOriginWindow: () => (allow ? liveWin : null),
		getNamedOrIndexedChild: (prop) => {
			if (prop === '0') return 'frame-0';
			if (prop === 'sidebar') return 'frame-sidebar';
			return undefined;
		},
		navigateFn: (url) => navigated.push(url),
		postMessageFn: (msg, opts, transfer) => posted.push([msg, opts, transfer]),
	});

	// Cross-origin: indexed and named child lookups succeed when handler returns a frame.
	assert.equal(win[0], 'frame-0');
	assert.equal(win.sidebar, 'frame-sidebar');
	assert.throws(() => win.unknownProp, isSecurityError);

	// postMessage forwards options object and transfer array verbatim.
	const buf = new ArrayBuffer(4);
	win.postMessage({ ok: true }, { targetOrigin: 'https://b.test' }, [buf]);
	assert.equal(posted.length, 1);
	assert.deepEqual(posted[0][0], { ok: true });
	assert.deepEqual(posted[0][1], { targetOrigin: 'https://b.test' });
	assert.deepEqual(posted[0][2], [buf]);

	// Assigning win.location triggers navigateFn.
	win.location = 'https://c.test/go';
	assert.deepEqual(navigated, ['https://c.test/go']);

	// Cross-origin mutation and introspection traps throw SecurityError.
	assert.throws(() => {
		win.custom = 1;
	}, isSecurityError);
	assert.throws(() => {
		delete win.custom;
	}, isSecurityError);
	assert.throws(() => Object.keys(win), isSecurityError);
	assert.throws(() => Object.setPrototypeOf(win, {}), isSecurityError);
	assert.equal(Object.getPrototypeOf(win), null);

	// Flip isSameOrigin to true and verify live delegation.
	allow = true;
	assert.equal(win.answer, 42);
	assert.deepEqual(win.document, { title: 'live' });
});
