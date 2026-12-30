import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					detectAdSlotElement,
					installWorkerDomGlobals,
				} from './src/vdom/WorkerDomBridge.ts';
				export {
					safeJsonClone,
					buildViewportRequestHeaders,
					parseViewportRequestHeaders,
					selectSrcsetCandidate,
					renderPageServerSide,
				} from './src/vdom/ResumableRuntime.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('ResumableRuntime safeJsonClone, viewport headers, and srcset selection handle edge cases and __proto__', async () => {
	const {
		safeJsonClone,
		buildViewportRequestHeaders,
		parseViewportRequestHeaders,
		selectSrcsetCandidate,
	} = await loadModules();

	const withProto = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
	const cloned = safeJsonClone(withProto);
	assert.equal(Object.prototype.polluted, undefined);
	assert.equal(cloned.ok, 1);
	assert.ok(Object.prototype.hasOwnProperty.call(cloned, '__proto__'));
	assert.deepEqual(Object.getOwnPropertyDescriptor(cloned, '__proto__').value, {
		polluted: true,
	});

	const cyclic = { a: 1 };
	cyclic.self = cyclic;
	assert.doesNotThrow(() => safeJsonClone(cyclic));

	const hdrs = buildViewportRequestHeaders({
		width: 1280,
		height: 720,
		dpr: 2,
		colorScheme: 'dark',
		mediaType: 'screen',
	});
	const parsed = parseViewportRequestHeaders(hdrs);
	assert.equal(parsed.width, 1280);
	assert.equal(parsed.height, 720);
	assert.equal(parsed.dpr, 2);

	assert.equal(
		selectSrcsetCandidate('a.png 400w, b.png 800w, c.png 1600w', {
			width: 600,
			height: 400,
			dpr: 1,
		}),
		'b.png',
	);
	assert.equal(
		selectSrcsetCandidate('x.png 1x, y.png 2x', {
			width: 600,
			height: 400,
			dpr: 2,
		}),
		'y.png',
	);
	assert.equal(
		selectSrcsetCandidate('', { width: 600, height: 400, dpr: 1 }),
		null,
	);
});

test('renderPageServerSide clamps extreme guest timers and keeps __proto__ storage safe', async () => {
	const { renderPageServerSide } = await loadModules();
	const res = await renderPageServerSide({
		url: 'https://example.test/',
		html: `<!doctype html><html><body><div id="out"></div><script>
			setTimeout(() => {}, 1e15);
			setTimeout(() => {}, -50);
			localStorage.setItem('__proto__', 'safe');
			document.getElementById('out').textContent = localStorage.getItem('__proto__') || 'none';
		</script></body></html>`,
		ssrBudgetMs: 2000,
	});
	assert.equal(Object.prototype.polluted, undefined);
	assert.equal(res.fellBackToRaw, false);
	assert.ok(res.snapshot.html.includes('safe'));
});

test('WorkerDomBridge detectAdSlotElement and installWorkerDomGlobals guard aborted fetch and XHR timeout', async () => {
	const { VirtualDocument, detectAdSlotElement, installWorkerDomGlobals } =
		await loadModules();

	const doc = new VirtualDocument();
	const normal = doc.createElement('div');
	normal.setAttribute('id', 'main-content');
	assert.equal(detectAdSlotElement(normal), null);

	const ad = doc.createElement('div');
	ad.setAttribute('id', 'div-gpt-ad-123');
	assert.equal(detectAdSlotElement(ad), '#div-gpt-ad-123');

	const realm = {};
	let fetchCalls = 0;
	const handle = installWorkerDomGlobals(realm, {
		doc,
		url: 'https://example.test/',
		origin: 'https://example.test',
		binaryFetchFn: async () => {
			fetchCalls += 1;
			return {
				ok: true,
				status: 200,
				statusText: 'OK',
				url: 'https://example.test/data',
				headers: [['content-type', 'text/plain']],
				body: new Uint8Array([111, 107]),
			};
		},
	});
	try {
		const ac = new AbortController();
		ac.abort(new Error('pre-aborted'));
		await assert.rejects(
			() => realm.fetch('https://example.test/data', { signal: ac.signal }),
			/pre-aborted/,
		);
		assert.equal(fetchCalls, 0);

		const xhr = new realm.XMLHttpRequest();
		xhr.open('GET', 'https://example.test/data', true);
		xhr.timeout = 1e15;
		xhr.abort();
		assert.equal(xhr.readyState, 0);
	} finally {
		handle.dispose?.();
	}
});
