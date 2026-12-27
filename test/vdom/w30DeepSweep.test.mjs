import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let workerMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w30-deep-sweep-'));
	const workerOut = path.join(tmpDir, 'vdomWorker.mjs');
	await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/vdom/vdomWorker.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: workerOut,
		logLevel: 'silent',
	});
	workerMod = await import(pathToFileURL(workerOut).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 15));

function createTestRuntime(initialHtml, url = 'https://itch.io/') {
	const posted = [];
	const pendingEvals = new Map();
	const runtime = new workerMod.VdomWorkerRuntime(
		(msg) => {
			posted.push(msg);
			if (
				msg &&
				msg.type === 'STOMP_EVAL_RESULT' &&
				pendingEvals.has(msg.requestId)
			) {
				const { resolve, reject } = pendingEvals.get(msg.requestId);
				pendingEvals.delete(msg.requestId);
				if (msg.ok) resolve(msg.value);
				else reject(new Error(String(msg.error ?? 'eval failed')));
			}
		},
		{ useWireProtocol: false },
	);
	runtime.handleMessage({
		type: 'INIT',
		tabId: 'w30-test',
		url,
		viewportWidth: 1280,
		viewportHeight: 800,
		html: initialHtml,
	});
	const evalCode = (code) =>
		new Promise((resolve, reject) => {
			const requestId = `eval-${Math.random().toString(36).slice(2)}`;
			pendingEvals.set(requestId, { resolve, reject });
			runtime.handleMessage({ type: 'EVAL', requestId, code });
		});
	return { runtime, posted, evalCode };
}

describe('Wave 30 initial LAYOUT_SYNC one-shot resize recovery (itch.io GameGridSizer)', () => {
	test('dispatches one-shot window resize after first non-zero LAYOUT_SYNC when scripts ran before layout', async () => {
		const html = `<!doctype html><html><body>
			<div id="grid" class="featured_game_grid_widget"></div>
			<script>
				window.__widths = [];
				window.__resizeCount = 0;
				function measure() {
					var el = document.getElementById('grid');
					window.__widths.push(Math.round(el.getBoundingClientRect().width));
				}
				window.addEventListener('resize', function () {
					window.__resizeCount++;
					measure();
				});
				measure();
			</script>
		</body></html>`;

		const { runtime, evalCode } = createTestRuntime(html, 'https://itch.io/');
		try {
			await flushMicrotasks();
			const gridEl = runtime.doc.getElementById('grid');
			assert.ok(gridEl, 'grid element should exist');

			// Before LAYOUT_SYNC arrives, boot script measured width=0.
			const beforeState = JSON.parse(
				await evalCode(
					'JSON.stringify({ widths: window.__widths, resizeCount: window.__resizeCount })',
				),
			);
			assert.deepEqual(beforeState, { widths: [0], resizeCount: 0 });

			// An all-zero LAYOUT_SYNC must NOT consume the one-shot trigger.
			runtime.handleMessage({
				type: 'LAYOUT_SYNC',
				entries: [{ nodeId: gridEl.nodeId, x: 0, y: 0, width: 0, height: 0 }],
			});
			await flushMicrotasks();
			const afterZero = JSON.parse(
				await evalCode(
					'JSON.stringify({ widths: window.__widths, resizeCount: window.__resizeCount })',
				),
			);
			assert.deepEqual(afterZero, { widths: [0], resizeCount: 0 });

			// First real non-zero LAYOUT_SYNC triggers one-shot resize with width=925.
			runtime.handleMessage({
				type: 'LAYOUT_SYNC',
				entries: [
					{ nodeId: gridEl.nodeId, x: 300, y: 598, width: 925, height: 1079 },
				],
			});
			await flushMicrotasks();
			const afterReal = JSON.parse(
				await evalCode(
					'JSON.stringify({ widths: window.__widths, resizeCount: window.__resizeCount })',
				),
			);
			assert.deepEqual(afterReal, { widths: [0, 925], resizeCount: 1 });

			// Subsequent LAYOUT_SYNC updates must NOT fire additional resize events.
			runtime.handleMessage({
				type: 'LAYOUT_SYNC',
				entries: [
					{ nodeId: gridEl.nodeId, x: 300, y: 598, width: 925, height: 1200 },
				],
			});
			await flushMicrotasks();
			const afterSecond = JSON.parse(
				await evalCode(
					'JSON.stringify({ widths: window.__widths, resizeCount: window.__resizeCount })',
				),
			);
			assert.deepEqual(afterSecond, { widths: [0, 925], resizeCount: 1 });
		} finally {
			runtime.dispose();
		}
	});

	test('resets initial layout trigger across LOAD_HTML navigations', async () => {
		const makeHtml = (label) => `<!doctype html><html><body>
			<div id="box"></div>
			<script>
				window.__label = ${JSON.stringify(label)};
				window.__resizes = 0;
				window.__lastW = Math.round(document.getElementById('box').getBoundingClientRect().width);
				window.addEventListener('resize', function () {
					window.__resizes++;
					window.__lastW = Math.round(document.getElementById('box').getBoundingClientRect().width);
				});
			</script>
		</body></html>`;

		const { runtime, evalCode } = createTestRuntime(
			makeHtml('page1'),
			'https://itch.io/',
		);
		try {
			await flushMicrotasks();
			const box1 = runtime.doc.getElementById('box');
			runtime.handleMessage({
				type: 'LAYOUT_SYNC',
				entries: [{ nodeId: box1.nodeId, x: 0, y: 0, width: 800, height: 200 }],
			});
			await flushMicrotasks();
			const p1 = JSON.parse(
				await evalCode(
					'JSON.stringify({ label: window.__label, resizes: window.__resizes, lastW: window.__lastW })',
				),
			);
			assert.deepEqual(p1, { label: 'page1', resizes: 1, lastW: 800 });

			// Navigate to page2: should get its own one-shot recovery on its first LAYOUT_SYNC.
			runtime.handleMessage({
				type: 'LOAD_HTML',
				url: 'https://itch.io/games',
				html: makeHtml('page2'),
			});
			await flushMicrotasks();
			const box2 = runtime.doc.getElementById('box');
			runtime.handleMessage({
				type: 'LAYOUT_SYNC',
				entries: [{ nodeId: box2.nodeId, x: 0, y: 0, width: 640, height: 300 }],
			});
			await flushMicrotasks();
			const p2 = JSON.parse(
				await evalCode(
					'JSON.stringify({ label: window.__label, resizes: window.__resizes, lastW: window.__lastW })',
				),
			);
			assert.deepEqual(p2, { label: 'page2', resizes: 1, lastW: 640 });
		} finally {
			runtime.dispose();
		}
	});
});

describe('Wave 30 createUnhandledRejectionReporter cross-realm Error & undefined formatting', () => {
	test('formats cross-realm Error/DOMException objects cleanly and deduplicates them', () => {
		const logged = [];
		const handler = workerMod.createUnhandledRejectionReporter(
			(msg, reason) => logged.push({ msg, reason }),
			5,
		);

		const crossRealmDomEx = {
			name: 'AbortError',
			message: 'The operation was aborted.',
		};
		handler({ reason: crossRealmDomEx, preventDefault() {} });
		handler({
			reason: { name: 'AbortError', message: 'The operation was aborted.' },
			preventDefault() {},
		});
		assert.equal(logged.length, 1);
		assert.match(
			logged[0].msg,
			/\[vdomWorker\] unhandledrejection \(1\/5\): AbortError: The operation was aborted\./,
		);

		const nameOnly = { name: 'SecurityError' };
		handler({ reason: nameOnly, preventDefault() {} });
		assert.equal(logged.length, 2);
		assert.match(
			logged[1].msg,
			/\[vdomWorker\] unhandledrejection \(2\/5\): SecurityError$/,
		);
	});

	test('default console.error logger omits duplicate primitive/undefined second argument', () => {
		const calls = [];
		const origError = console.error;
		console.error = (...args) => calls.push(args);
		try {
			const handler = workerMod.createUnhandledRejectionReporter();
			handler({ reason: undefined, preventDefault() {} });
			handler({ reason: new Error('boom'), preventDefault() {} });
		} finally {
			console.error = origError;
		}
		assert.equal(calls.length, 2);
		assert.equal(calls[0].length, 1);
		assert.match(calls[0][0], /unhandledrejection \(1\/20\): undefined$/);
		assert.equal(calls[1].length, 2);
		assert.match(calls[1][0], /unhandledrejection \(2\/20\): Error: boom$/);
	});
});

describe('Flex-grow root container viewport geometry fallback (openstreetmap.org #map)', () => {
	test('reports viewport dimensions for shallow flex-grow containers before LAYOUT_SYNC, then adopts host layout', async () => {
		const html = `<!doctype html><html class="h-100"><body class="map-layout h-100 d-flex flex-column overflow-hidden">
			<div id="content" class="d-flex flex-column flex-md-row flex-grow-1 overflow-hidden">
				<div id="sidebar" class="bg-body flex-shrink-0"></div>
				<div id="map" class="bg-body-secondary flex-grow-1 z-0"></div>
				<div id="hidden-map" class="flex-grow-1 d-none"></div>
			</div>
			<script>
				window.__boot = {};
				window.__resizes = 0;
				document.addEventListener('DOMContentLoaded', function () {
					var map = document.getElementById('map');
					var sidebar = document.getElementById('sidebar');
					var hidden = document.getElementById('hidden-map');
					window.__boot = {
						mapW: map.clientWidth,
						mapH: map.clientHeight,
						sidebarW: sidebar.clientWidth,
						hiddenW: hidden.clientWidth,
					};
				});
				window.addEventListener('resize', function () {
					window.__resizes++;
					var map = document.getElementById('map');
					window.__afterResize = { w: map.clientWidth, h: map.clientHeight };
				});
			</script>
		</body></html>`;

		const { runtime, evalCode } = createTestRuntime(
			html,
			'https://www.openstreetmap.org/',
		);
		try {
			await flushMicrotasks();
			const mapEl = runtime.doc.getElementById('map');
			assert.ok(mapEl, '#map element should exist');

			const boot = JSON.parse(await evalCode('JSON.stringify(window.__boot)'));
			assert.equal(boot.mapW, 1280);
			assert.equal(boot.mapH, 720);
			assert.equal(boot.sidebarW, 0);
			assert.equal(boot.hiddenW, 0);

			runtime.handleMessage({
				type: 'LAYOUT_SYNC',
				entries: [
					{
						nodeId: mapEl.nodeId,
						x: 350,
						y: 55,
						width: 930,
						height: 665,
						clientWidth: 930,
						clientHeight: 665,
					},
				],
			});
			await flushMicrotasks();

			const after = JSON.parse(
				await evalCode(
					'JSON.stringify({ resizes: window.__resizes, afterResize: window.__afterResize })',
				),
			);
			assert.deepEqual(after, {
				resizes: 1,
				afterResize: { w: 930, h: 665 },
			});
		} finally {
			runtime.dispose();
		}
	});
});
