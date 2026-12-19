import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}w17-firefox-yt-sidebar-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { StompRealm } from './src/realm/StompRealm';
			export { VirtualDocument } from './src/vdom/VirtualDOM';
			export { ScopedStyleEngine } from './src/vdom/ScopedCSS';
			export { bindWorkerDomToRealm, installWorkerDomGlobals } from './src/vdom/WorkerDomBridge';
		`,
		resolveDir: root,
		sourcefile: 'w17-firefox-yt-sidebar-entry.ts',
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	StompRealm,
	VirtualDocument,
	ScopedStyleEngine,
	bindWorkerDomToRealm,
	installWorkerDomGlobals,
} = await import(pathToFileURL(bundlePath).href);

const flushMicrotasks = async (ticks = 5) => {
	for (let i = 0; i < ticks; i++) {
		await Promise.resolve();
	}
	await new Promise((r) => setTimeout(r, 10));
};

describe('w17 Firefox YouTube sidebar disposed-realm guards', () => {
	test('queueMicrotask is wrapped even when target already provides it and suppressed after dispose', async () => {
		const target = Object.create(null);
		target.queueMicrotask = (fn) => queueMicrotask(fn);
		const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
		const styleEngine = new ScopedStyleEngine('w17-mt');
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://www.youtube.com/',
			origin: 'https://www.youtube.com',
		});

		let beforeDisposeRan = false;
		let afterDisposeRan = false;
		target.queueMicrotask(() => {
			beforeDisposeRan = true;
		});
		handle.dispose();
		target.queueMicrotask(() => {
			afterDisposeRan = true;
		});

		await flushMicrotasks();
		assert.equal(
			beforeDisposeRan,
			false,
			'microtask queued before dispose() must not run after dispose()',
		);
		assert.equal(
			afterDisposeRan,
			false,
			'microtask queued after dispose() must not run',
		);
	});

	test('in-flight fetch() resolve and reject are suppressed after dispose()', async () => {
		let resolveFetch;
		let rejectFetch;
		let callCount = 0;
		const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
		const styleEngine = new ScopedStyleEngine('w17-fetch');
		const target = Object.create(null);
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://www.youtube.com/',
			origin: 'https://www.youtube.com',
			fetchFn: (url) => {
				callCount += 1;
				if (String(url).includes('reject')) {
					return new Promise((_res, rej) => {
						rejectFetch = rej;
					});
				}
				return new Promise((res) => {
					resolveFetch = res;
				});
			},
		});

		let resolved = false;
		let rejected = false;
		let finalized = false;

		target
			.fetch('https://www.youtube.com/youtubei/v1/guide')
			.then(() => {
				resolved = true;
			})
			.finally(() => {
				finalized = true;
			});
		target
			.fetch('https://www.youtube.com/youtubei/v1/reject')
			.catch(() => {
				rejected = true;
			})
			.finally(() => {
				finalized = true;
			});

		assert.equal(callCount, 2);
		handle.dispose();

		resolveFetch(new Response('{}', { status: 200 }));
		rejectFetch(new Error('VdomWorkerRuntime navigated'));

		// Calling fetch() after dispose() must not invoke fetchFn.
		let postDisposeSettled = false;
		target.fetch('https://www.youtube.com/after-dispose').then(
			() => {
				postDisposeSettled = true;
			},
			() => {
				postDisposeSettled = true;
			},
		);

		await flushMicrotasks();
		assert.equal(
			callCount,
			2,
			'fetch() after dispose() must not invoke fetchFn',
		);
		assert.equal(
			resolved,
			false,
			'resolved fetch must not settle after dispose()',
		);
		assert.equal(
			rejected,
			false,
			'rejected fetch must not settle after dispose()',
		);
		assert.equal(
			finalized,
			false,
			'finally handler must not run after dispose()',
		);
		assert.equal(postDisposeSettled, false);
	});

	test('in-flight binaryFetchFn resolve and reject are suppressed after dispose()', async () => {
		let resolveBin;
		let rejectBin;
		const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
		const styleEngine = new ScopedStyleEngine('w17-bin');
		const target = Object.create(null);
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://www.youtube.com/',
			origin: 'https://www.youtube.com',
			binaryFetchFn: (url) => {
				if (String(url).includes('reject')) {
					return new Promise((_res, rej) => {
						rejectBin = rej;
					});
				}
				return new Promise((res) => {
					resolveBin = res;
				});
			},
		});

		let settled = false;
		target.fetch('https://www.youtube.com/ok').then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		target.fetch('https://www.youtube.com/reject').then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		await flushMicrotasks(2);
		handle.dispose();
		resolveBin({
			ok: true,
			status: 200,
			statusText: 'OK',
			headers: { 'content-type': 'application/json' },
			url: 'https://www.youtube.com/ok',
			body: new TextEncoder().encode('{}').buffer,
		});
		rejectBin(new Error('VdomWorkerRuntime navigated'));

		await flushMicrotasks();
		assert.equal(
			settled,
			false,
			'binaryFetchFn continuations must not settle after dispose()',
		);
	});

	test('StompRealm navigation dispose suppresses YouTube-style clearTimeout/document/contentType errors', async () => {
		let rejectApi;
		const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
		doc.parseHTML('<!doctype html><html><head></head><body></body></html>');
		const styleEngine = new ScopedStyleEngine('w17-realm');
		const realm = new StompRealm({
			id: 'w17-realm',
			origin: 'https://www.youtube.com',
			url: 'https://www.youtube.com/',
			allowSloppyScripts: true,
		});
		const bridge = bindWorkerDomToRealm(realm, {
			doc,
			styleEngine,
			url: 'https://www.youtube.com/',
			origin: 'https://www.youtube.com',
			fetchFn: () =>
				new Promise((_res, rej) => {
					rejectApi = rej;
				}),
		});

		const errors = [];
		const onUnhandled = (err) => errors.push(err);
		process.on('unhandledRejection', onUnhandled);

		try {
			// Mirrors YouTube m=base L2539 (J7J contentType), L3688 (clearTimeout),
			// and m=late,app L7392 (document.body) executing in fetch/microtask callbacks.
			realm.evaluate(`
				const timer = setTimeout(() => {}, 1000);
				fetch('https://www.youtube.com/youtubei/v1/guide').catch(() => {
					clearTimeout(timer);
					void document.body;
					const d = document;
					void d.contentType;
				});
				queueMicrotask(() => {
					clearTimeout(timer);
					void document.body;
					void document.contentType;
				});
				undefined;
			`);

			bridge.dispose();
			rejectApi(new Error('VdomWorkerRuntime navigated'));
			realm.dispose();

			await flushMicrotasks();
			assert.deepEqual(errors, []);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});

	test('vdomWorker.ts handleLoadHtml disposes domBridge before rejecting in-flight fetches', () => {
		const src = readFileSync(`${root}src/vdom/vdomWorker.ts`, 'utf8');
		const fnStart = src.indexOf('private handleLoadHtml(');
		assert.ok(fnStart >= 0, 'handleLoadHtml not found');
		const body = src.slice(fnStart, fnStart + 4000);
		const disposeIdx = body.indexOf('this.domBridge.dispose()');
		const webStoreRejectIdx = body.indexOf(
			'this.pendingWebStoreCalls.values()',
		);
		const fetchRejectIdx = body.indexOf('this.pendingResourceFetches.values()');
		const binRejectIdx = body.indexOf(
			'this.pendingBinaryResourceFetches.values()',
		);
		const streamRejectIdx = body.indexOf('this.pendingStreamFetches.values()');
		assert.ok(
			disposeIdx >= 0,
			'domBridge.dispose() not found in handleLoadHtml',
		);
		assert.ok(
			disposeIdx < webStoreRejectIdx,
			'dispose must precede webStore reject',
		);
		assert.ok(
			disposeIdx < fetchRejectIdx,
			'dispose must precede resource fetch reject',
		);
		assert.ok(
			disposeIdx < binRejectIdx,
			'dispose must precede binary fetch reject',
		);
		assert.ok(
			disposeIdx < streamRejectIdx,
			'dispose must precede stream fetch error',
		);
	});
});
