import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function withFakeHost(fn) {
	const origWindow = globalThis.window;
	const origDocument = globalThis.document;
	const origGetComputedStyle = globalThis.getComputedStyle;
	const origResizeObserver = globalThis.ResizeObserver;

	const winListeners = new Map();
	const docListeners = new Map();
	const observed = [];

	const fakeWindow = {
		innerWidth: 1000,
		innerHeight: 800,
		outerWidth: 1016,
		outerHeight: 888,
		length: 0,
		addEventListener(type, cb) {
			winListeners.set(type, [...(winListeners.get(type) ?? []), cb]);
		},
	};
	fakeWindow.top = fakeWindow;

	const fakeDocument = {
		addEventListener(type, cb) {
			docListeners.set(type, [...(docListeners.get(type) ?? []), cb]);
		},
	};

	globalThis.window = fakeWindow;
	globalThis.document = fakeDocument;
	globalThis.getComputedStyle = (el) =>
		el._style ?? {
			paddingLeft: '0px',
			paddingTop: '0px',
			paddingRight: '0px',
			paddingBottom: '0px',
		};
	globalThis.ResizeObserver = class FakeResizeObserver {
		constructor(cb) {
			this.cb = cb;
			FakeResizeObserver.last = this;
		}
		observe(el) {
			observed.push(el);
		}
	};

	return Promise.resolve()
		.then(() =>
			fn({ fakeWindow, fakeDocument, winListeners, docListeners, observed }),
		)
		.finally(() => {
			globalThis.window = origWindow;
			globalThis.document = origDocument;
			globalThis.getComputedStyle = origGetComputedStyle;
			globalThis.ResizeObserver = origResizeObserver;
		});
}

function makeFrame({
	win,
	isConnected = true,
	left = 10,
	top = 48,
	clientLeft = 2,
	clientTop = 3,
	clientWidth = 900,
	clientHeight = 700,
	padding = { left: '4px', top: '5px', right: '6px', bottom: '7px' },
}) {
	return {
		contentWindow: win,
		isConnected,
		clientLeft,
		clientTop,
		clientWidth,
		clientHeight,
		getBoundingClientRect: () => ({ left, top }),
		_style: {
			paddingLeft: padding.left,
			paddingTop: padding.top,
			paddingRight: padding.right,
			paddingBottom: padding.bottom,
		},
	};
}

test('measureGeometry handles chrome clamp, non-top, single-frame, and multi-frame paths', async () => {
	const mod = await bundleAndImport('src/controller/geometry.ts');

	await withFakeHost(({ fakeWindow }) => {
		const w0 = { id: 0 };
		const w1 = { id: 1 };
		const w2 = { id: 2 };
		const f0 = makeFrame({ win: w0 });
		const f2 = makeFrame({
			win: w2,
			left: 20,
			top: 10,
			clientLeft: 0,
			clientTop: 0,
			clientWidth: 1200,
			clientHeight: 900,
			padding: { left: 'bad', top: '0', right: '0', bottom: '0' },
		});
		const disconnected = makeFrame({ win: w1, isConnected: false });

		// Non-top window returns empty frames and clamped chrome.
		fakeWindow.top = {};
		fakeWindow.outerWidth = 990;
		fakeWindow.outerHeight = 850;
		fakeWindow.length = 1;
		fakeWindow[0] = w0;
		assert.deepEqual(mod.measureGeometry([f0]), {
			chrome: [0, 50],
			frames: [],
		});

		// Single-frame path computes content box offsets and chrome deltas.
		fakeWindow.top = fakeWindow;
		fakeWindow.outerWidth = 1016;
		fakeWindow.outerHeight = 888;
		const single = mod.measureGeometry([
			makeFrame({ win: w1 }), // not window[0], skipped
			f0,
		]);
		assert.deepEqual(single, {
			chrome: [16, 88],
			frames: [
				[10 + 2 + 4, 48 + 3 + 5, 1000 - (900 - 4 - 6), 800 - (700 - 5 - 7)],
			],
		});

		// Multi-frame path preserves slot indices with null gaps and clamps negative deltas.
		fakeWindow.length = 3;
		fakeWindow[0] = w0;
		fakeWindow[1] = w1;
		fakeWindow[2] = w2;
		const multi = mod.measureGeometry([disconnected, f2]);
		assert.deepEqual(multi, {
			chrome: [16, 88],
			frames: [null, null, [20, 10, 0, 0]],
		});
	});
});

test('shareGeometry freezes sanitized geometry and sharedGeometry reads it back', async () => {
	const mod = await bundleAndImport('src/controller/geometry.ts');
	const target = {};
	assert.equal(mod.sharedGeometry(target), undefined);

	mod.shareGeometry(target, {
		chrome: [12, Number.NaN],
		frames: [[1, 2, Infinity, 4], [1, 2], null],
	});

	const stored = mod.sharedGeometry(target);
	assert.deepEqual(stored, {
		chrome: [12, 0],
		frames: [[1, 2, 0, 4], null, null],
	});
	assert.equal(Object.isFrozen(stored), true);
	assert.equal(Object.isFrozen(stored.chrome), true);
	assert.equal(Object.isFrozen(stored.frames), true);
	assert.equal(Object.isFrozen(stored.frames[0]), true);

	// Missing chrome/frames sanitize to empty defaults.
	const target2 = {};
	mod.shareGeometry(target2, {});
	assert.deepEqual(mod.sharedGeometry(target2), {
		chrome: [0, 0],
		frames: [],
	});
});

test('GeometryWatch dedupes updates, handles errors, and observes resize/fullscreen', async () => {
	const mod = await bundleAndImport('src/controller/geometry.ts');

	await withFakeHost(
		async ({ fakeWindow, winListeners, docListeners, observed }) => {
			const delivered = [];
			let shouldThrow = false;
			let deliverError = false;
			let rejectAsync = false;

			const watch = new mod.GeometryWatch(
				() => {
					if (shouldThrow) throw new Error('elements failed');
					return [];
				},
				(geom) => {
					delivered.push(geom);
					if (deliverError) throw new Error('deliver failed');
					if (rejectAsync) return Promise.reject(new Error('async failed'));
					return Promise.resolve();
				},
			);

			await watch.update();
			assert.equal(delivered.length, 1);

			// Unchanged geometry does not redeliver.
			await watch.update();
			assert.equal(delivered.length, 1);

			// Changed chrome triggers delivery; thrown sync error is swallowed.
			deliverError = true;
			fakeWindow.outerHeight = 900;
			await watch.update();
			assert.equal(delivered.length, 2);

			// Rejected promise from deliver is swallowed.
			deliverError = false;
			rejectAsync = true;
			fakeWindow.outerHeight = 910;
			await watch.update();
			assert.equal(delivered.length, 3);

			// Error from elements() skips delivery.
			shouldThrow = true;
			fakeWindow.outerHeight = 920;
			await watch.update();
			assert.equal(delivered.length, 3);

			// observe() installs listeners once and schedules an async update.
			shouldThrow = false;
			rejectAsync = false;
			const el1 = {};
			const el2 = {};
			watch.observe(el1);
			watch.observe(el2);
			assert.deepEqual(observed, [el1, el2]);
			assert.equal(winListeners.get('resize')?.length, 1);
			assert.equal(docListeners.get('fullscreenchange')?.length, 1);

			await new Promise((r) => setTimeout(r, 20));
			assert.equal(delivered.length, 4);
		},
	);
});
