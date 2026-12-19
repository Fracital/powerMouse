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
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w26-bbc-next-'));
	const out = path.join(tmpDir, 'vdomWorker.mjs');
	await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/vdom/vdomWorker.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	workerMod = await import(pathToFileURL(out).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('w26 BBC News Next.js hydration diagnostics', () => {
	test('VdomWorkerRuntime preserves #__next and #__NEXT_DATA__ across deferred scripts', async () => {
		const scripts = {
			'https://www.bbc.com/chunk-1.js': `
				globalThis.__seenCurrentScript = !!(document.currentScript && document.currentScript.src.includes('chunk-1.js'));
				globalThis.__nextDataLen = (document.getElementById('__NEXT_DATA__')?.textContent || '').length;
				globalThis.__nextKidsBefore = document.getElementById('__next')?.children.length || 0;
			`,
		};
		const rt = new workerMod.VdomWorkerRuntime(() => {}, {
			useWireProtocol: false,
			useWireFetch: false,
			fetchResource: async (url) => scripts[url] ?? '',
		});
		try {
			rt.handleMessage({
				type: 'INIT',
				tabId: 'bbc-unit-1',
				url: 'https://www.bbc.com/news',
				viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
			});
			rt.handleMessage({
				type: 'LOAD_HTML',
				url: 'https://www.bbc.com/news',
				html: `<!doctype html><html><head>
					<script defer src="https://www.bbc.com/chunk-1.js"></script>
				</head><body>
					<div id="__next"><div class="app"><h1>BBC News</h1></div></div>
					<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}},"page":"/news","buildId":"test"}</script>
				</body></html>`,
			});
			await new Promise((r) => setTimeout(r, 150));

			const g = rt.realm.globalThis;
			assert.equal(g.__seenCurrentScript, true);
			assert.ok(g.__nextDataLen > 20);
			assert.equal(g.__nextKidsBefore, 1);
			assert.equal(rt.doc.getElementById('__next').children.length, 1);
		} finally {
			rt.dispose?.();
		}
	});

	test('resolves legacy PerformanceTiming attribute names in performance.measure(..., "navigationStart", ...)', async () => {
		const rt = new workerMod.VdomWorkerRuntime(() => {}, {
			useWireProtocol: false,
			useWireFetch: false,
			fetchResource: async () => '',
		});
		try {
			rt.handleMessage({
				type: 'INIT',
				tabId: 'bbc-unit-2',
				url: 'https://www.bbc.com/news',
				viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
			});
			rt.handleMessage({
				type: 'LOAD_HTML',
				url: 'https://www.bbc.com/news',
				html: '<!doctype html><html><body><div id="__next"><div class="app">SSR</div></div></body></html>',
			});
			const perf = rt.realm.globalThis.performance;
			perf.mark('beforeRender');
			let measure;
			assert.doesNotThrow(() => {
				measure = perf.measure(
					'Next.js-before-hydration',
					'navigationStart',
					'beforeRender',
				);
			});
			assert.equal(measure.name, 'Next.js-before-hydration');
			assert.equal(measure.entryType, 'measure');
			assert.equal(measure.startTime, 0);
			assert.ok(measure.duration >= 0);
			assert.throws(
				() => perf.measure('bad', 'definitelyNotAMark', 'beforeRender'),
				/Performance mark "definitelyNotAMark" does not exist/,
			);
		} finally {
			rt.dispose?.();
		}
	});
});
