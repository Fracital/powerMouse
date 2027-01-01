import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadHostGeometry() {
	const stubPlugin = {
		name: 'host-geometry-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\.\/\.\.\/config$/ }, () => ({
				path: 'config-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^config-stub$/, namespace: 'stub' }, () => ({
				contents: 'export const HOST_GEOMETRY = "__hostGeom";',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/siteWindows$/ }, () => ({
				path: 'site-windows-stub',
				namespace: 'stub',
			}));
			build.onLoad(
				{ filter: /^site-windows-stub$/, namespace: 'stub' },
				() => ({
					contents: `
						export function nativeLength() { return this._len ?? 0; }
						export function nativeParent() { return this._parent ?? this; }
						export function nativeTopOf() { return this._top ?? this; }
					`,
					loader: 'js',
				}),
			);
		},
	};
	const entry = path.join(ROOT, 'src/inject/dom/hostGeometry.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { hostGeometry } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins: [stubPlugin],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/dom/hostGeometry.ts computes outer size, screen offsets, avail clamping, fullscreen 0, and rejects forged windows', async () => {
	const { hostGeometry } = await loadHostGeometry();

	const top = { _len: 1 };
	let innerW = 1000;
	const innerH = 700;
	let availW = 1920;
	const availH = 1080;
	let nativeSX = 50;
	const nativeSY = 60;
	const screen = {};
	const screenProto = {};
	Object.defineProperty(screenProto, 'availWidth', {
		configurable: true,
		get: () => availW,
	});
	Object.defineProperty(screenProto, 'availHeight', {
		configurable: true,
		get: () => availH,
	});
	Object.setPrototypeOf(screen, screenProto);

	const win = {
		_top: top,
		_parent: top,
		_len: 0,
		screen,
		Screen: { prototype: screenProto },
	};
	top[0] = win;
	top.__hostGeom = {
		chrome: [16, 88],
		frames: { 0: [10, 48, 0, 96] },
	};

	const defs = {
		innerWidth: () => innerW,
		innerHeight: () => innerH,
		outerWidth: () => 1200,
		outerHeight: () => 900,
		screenX: () => nativeSX,
		screenY: () => nativeSY,
		screenLeft: () => nativeSX,
		screenTop: () => nativeSY,
	};
	for (const [k, get] of Object.entries(defs)) {
		Object.defineProperty(win, k, { configurable: true, get });
	}

	const proxyModule = {
		wrapFunction: (fn, handler) =>
			function (...args) {
				return handler(fn, this, args);
			},
	};
	hostGeometry(
		{ global: win, names: { client: '__stompClient' } },
		proxyModule,
	);

	// Normal window: viewport + browser chrome, native screen + frame offset
	assert.equal(win.outerWidth, 1016);
	assert.equal(win.outerHeight, 788);
	assert.equal(win.screenX, 60);
	assert.equal(win.screenY, 108);
	assert.equal(win.screenLeft, 60);
	assert.equal(win.screenTop, 108);

	// Receiver !== global returns native untouched
	const other = Object.create(win);
	assert.equal(other.outerWidth, 1200);

	// Clamped to screen availWidth/availHeight when viewport + chrome exceeds it
	innerW = 1915;
	availW = 1920;
	assert.equal(win.outerWidth, 1920);

	// Fullscreen (native === 0 and avail === innerDim) keeps screenX/screenY at 0
	nativeSX = 0;
	innerW = 1920;
	availW = 1920;
	assert.equal(win.screenX, 0);

	// Forged HOST_GEOMETRY on a window carrying clientName is ignored
	const forgedTop = { _len: 1, __stompClient: {} };
	forgedTop.__hostGeom = {
		chrome: [999, 999],
		frames: { 0: [999, 999, 0, 0] },
	};
	const forgedWin = {
		_top: forgedTop,
		_parent: forgedTop,
		_len: 0,
		screen,
		Screen: { prototype: screenProto },
	};
	forgedTop[0] = forgedWin;
	for (const [k, get] of Object.entries(defs)) {
		Object.defineProperty(forgedWin, k, { configurable: true, get });
	}
	hostGeometry(
		{ global: forgedWin, names: { client: '__stompClient' } },
		proxyModule,
	);
	assert.equal(forgedWin.outerWidth, 1200);
});
