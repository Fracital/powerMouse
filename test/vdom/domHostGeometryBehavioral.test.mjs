import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleHostGeometry() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { hostGeometry } from './src/inject/dom/hostGeometry.ts';
				export { HOST_GEOMETRY } from './src/config.ts';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-sitewindows',
				setup(build) {
					build.onResolve({ filter: /^\.\/siteWindows$/ }, () => ({
						path: 'stub-sw',
						namespace: 'stub-sw',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-sw' }, () => ({
						contents: `
							export function nativeLength() { return this._children?.length ?? 0; }
							export function nativeParent() { return this._parent; }
							export function nativeTopOf() { return this._top; }
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const CLIENT_KEY = '__stompClient';

function makeProxyModule() {
	return {
		wrapFunction(target, handler) {
			return function (...args) {
				return handler(target, this, args);
			};
		},
	};
}

function makeWin({
	innerWidth = 1000,
	innerHeight = 700,
	outerWidth = 1200,
	outerHeight = 900,
	screenX = 50,
	screenY = 40,
	availWidth = 1920,
	availHeight = 1080,
} = {}) {
	const win = {
		Screen: { prototype: {} },
		_children: [],
	};
	const defs = {
		innerWidth,
		innerHeight,
		outerWidth,
		outerHeight,
		screenX,
		screenY,
		screenLeft: screenX,
		screenTop: screenY,
		screen: { availWidth, availHeight },
	};
	for (const [k, v] of Object.entries(defs)) {
		Object.defineProperty(win, k, {
			configurable: true,
			get: () => v,
		});
	}
	return win;
}

test('hostGeometry returns early when required getters are missing', async () => {
	const { hostGeometry } = await bundleHostGeometry();
	const bare = { Screen: { prototype: {} } };
	hostGeometry(
		{ global: bare, names: { client: CLIENT_KEY } },
		makeProxyModule(),
	);
	assert.equal(Object.getOwnPropertyDescriptor(bare, 'outerWidth'), undefined);
});

test('hostGeometry computes outer size and screen offsets from real top HOST_GEOMETRY', async () => {
	const { hostGeometry, HOST_GEOMETRY } = await bundleHostGeometry();
	const top = makeWin();
	const frame = makeWin({ innerWidth: 960, innerHeight: 620 });
	top._children = [frame];
	top[0] = frame;
	frame._parent = top;
	frame._top = top;
	top[HOST_GEOMETRY] = {
		chrome: [16, 84],
		frames: [[20, 96, 200, 100]],
	};

	hostGeometry(
		{ global: frame, names: { client: CLIENT_KEY } },
		makeProxyModule(),
	);

	assert.equal(frame.outerWidth, 976);
	assert.equal(frame.outerHeight, 704);
	assert.equal(frame.screenX, 70);
	assert.equal(frame.screenLeft, 70);
	assert.equal(frame.screenY, 136);
	assert.equal(frame.screenTop, 136);

	// Non-global receiver returns native value untouched
	const other = {};
	const owGet = Object.getOwnPropertyDescriptor(frame, 'outerWidth').get;
	assert.equal(owGet.call(other), 1200);
});

test('hostGeometry clamps outer size to availWidth/availHeight and keeps fullscreen screenX/Y at 0', async () => {
	const { hostGeometry, HOST_GEOMETRY } = await bundleHostGeometry();
	const top = makeWin();
	const frame = makeWin({
		innerWidth: 1920,
		innerHeight: 1080,
		screenX: 0,
		screenY: 0,
		availWidth: 1920,
		availHeight: 1080,
	});
	top._children = [frame];
	top[0] = frame;
	frame._parent = top;
	frame._top = top;
	top[HOST_GEOMETRY] = {
		chrome: [16, 84],
		frames: [[20, 96, 200, 100]],
	};

	hostGeometry(
		{ global: frame, names: { client: CLIENT_KEY } },
		makeProxyModule(),
	);

	assert.equal(frame.outerWidth, 1920);
	assert.equal(frame.outerHeight, 1080);
	assert.equal(frame.screenX, 0);
	assert.equal(frame.screenY, 0);
});

test('hostGeometry ignores HOST_GEOMETRY placed on a proxied document window', async () => {
	const { hostGeometry, HOST_GEOMETRY } = await bundleHostGeometry();
	const top = makeWin();
	const frame = makeWin({ outerWidth: 1200, outerHeight: 900, screenX: 50 });
	top._children = [frame];
	top[0] = frame;
	frame._parent = top;
	frame._top = top;
	// Marked with clientName -> untrusted proxied document
	top[CLIENT_KEY] = {};
	top[HOST_GEOMETRY] = {
		chrome: [16, 84],
		frames: [[20, 96, 200, 100]],
	};

	hostGeometry(
		{ global: frame, names: { client: CLIENT_KEY } },
		makeProxyModule(),
	);

	assert.equal(frame.outerWidth, 1200);
	assert.equal(frame.outerHeight, 900);
	assert.equal(frame.screenX, 50);
});
