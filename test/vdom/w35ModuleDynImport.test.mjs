import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					installWorkerPlatformApis,
					discoverModuleWorkerDependencies,
					rewriteModuleWorkerSpecifiers,
				} from './src/vdom/WorkerPlatformApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${b64}`);
}

function withMockedNestedWorkerGlobals(WorkerImpl, fn) {
	class MockWorkerGlobalScope {}
	const createdBlobs = new Map();
	const revokedUrls = [];
	const prev = {
		Worker: globalThis.Worker,
		WorkerGlobalScope: globalThis.WorkerGlobalScope,
		self: globalThis.self,
		createObjectURL: URL.createObjectURL,
		revokeObjectURL: URL.revokeObjectURL,
		ErrorEvent: globalThis.ErrorEvent,
		MessageEvent: globalThis.MessageEvent,
	};
	globalThis.Worker = WorkerImpl;
	globalThis.WorkerGlobalScope = MockWorkerGlobalScope;
	globalThis.self = new MockWorkerGlobalScope();
	let blobSeq = 0;
	URL.createObjectURL = (blob) => {
		const url = `blob:https://stomp.test/w35-${++blobSeq}`;
		createdBlobs.set(url, blob);
		return url;
	};
	URL.revokeObjectURL = (url) => {
		revokedUrls.push(url);
		createdBlobs.delete(url);
	};
	if (typeof globalThis.ErrorEvent !== 'function') {
		globalThis.ErrorEvent = class ErrorEvent extends Event {
			constructor(type, init = {}) {
				super(type);
				this.message = init.message ?? '';
				this.filename = init.filename ?? '';
				this.lineno = init.lineno ?? 0;
				this.colno = init.colno ?? 0;
				this.error = init.error ?? null;
			}
		};
	}
	return Promise.resolve()
		.then(() => fn({ createdBlobs, revokedUrls }))
		.finally(() => {
			globalThis.Worker = prev.Worker;
			globalThis.WorkerGlobalScope = prev.WorkerGlobalScope;
			globalThis.self = prev.self;
			URL.createObjectURL = prev.createObjectURL;
			URL.revokeObjectURL = prev.revokeObjectURL;
			globalThis.ErrorEvent = prev.ErrorEvent;
			globalThis.MessageEvent = prev.MessageEvent;
		});
}

function createFakeWorkerRealm() {
	const target = new EventTarget();
	target.fetch = async () => new Response('native', { status: 200 });
	return target;
}

function flushMicrotasks(turns = 12) {
	let p = Promise.resolve();
	for (let i = 0; i < turns; i++) {
		p = p.then(() => undefined);
	}
	return p;
}

test('rewriteModuleWorkerSpecifiers rewrites dynamic import expressions safely while ignoring comments, strings, regexes, and methods', async () => {
	const mod = await loadBundle();
	const base = 'https://shellshock.io/rust/worker.js';
	const src = `
// comment: import(commented) import('./c.js') import.meta.url
/* block: import(blocked) */
const s1 = "import(inDouble)";
const s2 = 'import(inSingle)';
const t1 = \`plain import(inTemplate)\`;
const re = /import\\(inRegex\\)/g;
const div = a / b;
const obj = {
	import(x) { return x; },
};
class Loader {
	async import(x) { return x; }
}
obj.import(memberCall);
obj?.import(optMemberCall);
const m1 = import(urlVar);
const m2 = import('./pkg/' + name + '.js');
const m3 = import(\`./pkg/\${name}.js\`);
const m4 = import(new URL('./pkg/render.js?315bed863', import.meta.url));
const m5 = import(urlVar, { with: { type: 'javascript' } });
const m6 = import('./pre.js');
const m7 = import('./late.js');
const t2 = \`val=\${await import(inInterp)}\`;
`;

	const rewritten = mod.rewriteModuleWorkerSpecifiers(
		src,
		base,
		(spec) => (spec === './pre.js' ? 'blob:https://stomp.test/pre' : null),
		{ dynamicImportHelper: 'self.__stomp_vdom_dyn_import__' },
	);

	// Comments, strings, template text, regexes, member calls, and methods untouched.
	assert.ok(
		rewritten.includes(
			"// comment: import(commented) import('./c.js') import.meta.url",
		),
	);
	assert.ok(rewritten.includes('/* block: import(blocked) */'));
	assert.ok(rewritten.includes('const s1 = "import(inDouble)";'));
	assert.ok(rewritten.includes("const s2 = 'import(inSingle)';"));
	assert.ok(rewritten.includes('const t1 = `plain import(inTemplate)`;'));
	assert.ok(rewritten.includes('const re = /import\\(inRegex\\)/g;'));
	assert.ok(rewritten.includes('import(x) { return x; }'));
	assert.ok(rewritten.includes('async import(x) { return x; }'));
	assert.ok(rewritten.includes('obj.import(memberCall);'));
	assert.ok(rewritten.includes('obj?.import(optMemberCall);'));

	// Dynamic imports rewritten through helper, with nested import.meta.url rewritten.
	assert.ok(
		rewritten.includes(
			'const m1 = self.__stomp_vdom_dyn_import__(urlVar, "https://shellshock.io/rust/worker.js");',
		),
	);
	assert.ok(
		rewritten.includes(
			"const m2 = self.__stomp_vdom_dyn_import__('./pkg/' + name + '.js', \"https://shellshock.io/rust/worker.js\");",
		),
	);
	assert.ok(
		rewritten.includes(
			'const m3 = self.__stomp_vdom_dyn_import__(`./pkg/${name}.js`, "https://shellshock.io/rust/worker.js");',
		),
	);
	assert.ok(
		rewritten.includes(
			'const m4 = self.__stomp_vdom_dyn_import__(new URL(\'./pkg/render.js?315bed863\', "https://shellshock.io/rust/worker.js"), "https://shellshock.io/rust/worker.js");',
		),
	);
	assert.ok(
		rewritten.includes(
			'const m5 = self.__stomp_vdom_dyn_import__(urlVar, "https://shellshock.io/rust/worker.js", { with: { type: \'javascript\' } });',
		),
	);
	// Pre-resolved static literal stays direct blob import; unresolved literal uses helper.
	assert.ok(
		rewritten.includes("const m6 = import('blob:https://stomp.test/pre');"),
	);
	assert.ok(
		rewritten.includes(
			'const m7 = self.__stomp_vdom_dyn_import__(\'./late.js\', "https://shellshock.io/rust/worker.js");',
		),
	);
	// Expression inside template literal interpolation is rewritten.
	assert.ok(
		rewritten.includes(
			'const t2 = `val=${await self.__stomp_vdom_dyn_import__(inInterp, "https://shellshock.io/rust/worker.js")}`;',
		),
	);

	// discoverModuleWorkerDependencies ignores comments/strings/member calls.
	const deps = mod.discoverModuleWorkerDependencies(src, base);
	assert.deepEqual(deps, [
		'https://shellshock.io/rust/pre.js',
		'https://shellshock.io/rust/late.js',
	]);
});

test('NativeNestedWorkerWrapper resolves dynamic import() via proxyPort with pre-resolved cache, recursive deps, error handling, and blob cleanup', async () => {
	const mod = await loadBundle();
	const spawned = [];
	const fetchedUrls = [];

	class MockNativeWorker {
		constructor(url, opts) {
			this.url = url;
			this.opts = opts;
			this.onmessage = null;
			this.onmessageerror = null;
			this.onerror = null;
			this.posted = [];
			this.terminated = false;
			spawned.push(this);
		}
		postMessage(data, transfer) {
			this.posted.push({ data, transfer });
		}
		terminate() {
			this.terminated = true;
		}
	}

	const moduleSources = new Map([
		[
			'https://shellshock.io/rust/worker.js',
			`import { boot } from './boot.js';
export async function loadRenderer(ver) {
	const url = new URL('./pkg/render.js?' + ver, import.meta.url);
	return import(url);
}`,
		],
		[
			'https://shellshock.io/rust/boot.js',
			`export function boot() { return import.meta.url; }`,
		],
		[
			'https://shellshock.io/rust/pkg/render.js?315bed863',
			`import { glue } from './wasm_glue.js';
export const meta = import.meta.url;
export function loadExtra(name) { return import('./extra/' + name + '.js'); }
export { glue };`,
		],
		[
			'https://shellshock.io/rust/pkg/wasm_glue.js',
			`export const glue = import.meta.url;`,
		],
		[
			'https://shellshock.io/rust/pkg/extra/shader.js',
			`export const shader = 'ok';`,
		],
	]);

	await withMockedNestedWorkerGlobals(
		MockNativeWorker,
		async ({ createdBlobs, revokedUrls }) => {
			const target = {};
			const handle = mod.installWorkerPlatformApis(target, {
				url: 'https://shellshock.io/',
				origin: 'https://shellshock.io',
				fetchFn: async (u) => {
					const href = String(u);
					fetchedUrls.push(href);
					const src = moduleSources.get(href);
					if (!src) return new Response('not found', { status: 404 });
					return new Response(src, {
						status: 200,
						headers: { 'content-type': 'application/javascript' },
					});
				},
			});

			const worker = new target.Worker('https://shellshock.io/rust/worker.js', {
				type: 'module',
			});
			const guestReceived = [];
			worker.onmessage = (ev) => guestReceived.push(ev.data);

			await flushMicrotasks(20);
			assert.equal(spawned.length, 1);

			const entryBlob = createdBlobs.get(spawned[0].url);
			assert.ok(entryBlob instanceof Blob);
			const entryText = await entryBlob.text();
			assert.ok(entryText.includes('__stomp_vdom_dyn_import__'));
			assert.ok(
				entryText.includes(
					'return self.__stomp_vdom_dyn_import__(url, "https://shellshock.io/rust/worker.js");',
				),
			);

			// Extract and execute the injected shim preamble in a simulated worker realm.
			const shimEndIdx = entryText.indexOf('\n');
			assert.ok(shimEndIdx > 0);
			const shimCode = entryText.slice(0, shimEndIdx);
			const workerRealm = createFakeWorkerRealm();
			const nativeImports = [];
			workerRealm.__stomp_vdom_native_import__ = async (targetUrl, opts) => {
				nativeImports.push({ targetUrl, opts });
				return { importedUrl: targetUrl };
			};
			new Function(
				'self',
				'Request',
				'Response',
				'Headers',
				'URL',
				'URLSearchParams',
				'Blob',
				'DOMException',
				shimCode,
			)(
				workerRealm,
				Request,
				Response,
				Headers,
				URL,
				URLSearchParams,
				Blob,
				DOMException,
			);

			assert.equal(typeof workerRealm.__stomp_vdom_dyn_import__, 'function');

			// Deliver the init proxyPort message to the simulated worker realm.
			const initMsg = spawned[0].posted[0];
			assert.equal(initMsg.data.__stomp_vdom_fetch_port__, true);
			const initEv = new MessageEvent('message', {
				data: initMsg.data,
				ports: initMsg.transfer,
			});
			workerRealm.dispatchEvent(initEv);

			// 1. Pre-resolved module (./boot.js) hits dynCache with zero extra fetches.
			const fetchesBeforeBoot = fetchedUrls.length;
			const bootRes = await workerRealm.__stomp_vdom_dyn_import__(
				'./boot.js',
				'https://shellshock.io/rust/worker.js',
			);
			assert.equal(fetchedUrls.length, fetchesBeforeBoot);
			assert.match(bootRes.importedUrl, /^blob:https:\/\/stomp\.test\/w35-/);

			// 2. Dynamic import of render.js?315bed863 fetches render.js + wasm_glue.js via proxy!
			const renderUrl = new URL(
				'./pkg/render.js?315bed863',
				'https://shellshock.io/rust/worker.js',
			);
			const renderRes = await workerRealm.__stomp_vdom_dyn_import__(
				renderUrl,
				'https://shellshock.io/rust/worker.js',
			);
			assert.match(renderRes.importedUrl, /^blob:https:\/\/stomp\.test\/w35-/);
			assert.ok(
				fetchedUrls.includes(
					'https://shellshock.io/rust/pkg/render.js?315bed863',
				),
			);
			assert.ok(
				fetchedUrls.includes('https://shellshock.io/rust/pkg/wasm_glue.js'),
			);

			// Verify rewritten render.js blob rewrites static import, import.meta.url, and nested dynamic import.
			const renderBlob = createdBlobs.get(renderRes.importedUrl);
			assert.ok(renderBlob instanceof Blob);
			const renderText = await renderBlob.text();
			assert.ok(
				renderText.includes(
					'"https://shellshock.io/rust/pkg/render.js?315bed863"',
				),
			);
			assert.ok(!renderText.includes("'./wasm_glue.js'"));
			assert.ok(renderText.includes('blob:https://stomp.test/w35-'));
			assert.ok(
				renderText.includes(
					"self.__stomp_vdom_dyn_import__('./extra/' + name + '.js', \"https://shellshock.io/rust/pkg/render.js?315bed863\")",
				),
			);

			// 3. Repeat dynamic import of render.js or its transitive dep wasm_glue.js hits worker cache.
			const fetchesAfterRender = fetchedUrls.length;
			const renderRes2 = await workerRealm.__stomp_vdom_dyn_import__(
				renderUrl.href,
				'https://shellshock.io/rust/worker.js',
			);
			assert.equal(renderRes2.importedUrl, renderRes.importedUrl);
			const glueRes = await workerRealm.__stomp_vdom_dyn_import__(
				'./wasm_glue.js',
				'https://shellshock.io/rust/pkg/render.js?315bed863',
			);
			assert.match(glueRes.importedUrl, /^blob:https:\/\/stomp\.test\/w35-/);
			assert.equal(fetchedUrls.length, fetchesAfterRender);

			// 4. Nested dynamic import inside render.js resolves relative to render.js's URL.
			const shaderRes = await workerRealm.__stomp_vdom_dyn_import__(
				'./extra/shader.js',
				'https://shellshock.io/rust/pkg/render.js?315bed863',
			);
			assert.match(shaderRes.importedUrl, /^blob:https:\/\/stomp\.test\/w35-/);
			assert.ok(
				fetchedUrls.includes('https://shellshock.io/rust/pkg/extra/shader.js'),
			);

			// 5. Missing dynamic module rejects with TypeError.
			await assert.rejects(
				() =>
					workerRealm.__stomp_vdom_dyn_import__(
						'./pkg/missing.js',
						'https://shellshock.io/rust/worker.js',
					),
				(err) => err instanceof TypeError && /404/.test(err.message),
			);

			// 6. Normal user messages still pass through; internal tagged messages are swallowed.
			spawned[0].onmessage(
				new MessageEvent('message', {
					data: { __stomp_vdom_internal__: true, op: 'dyn_import' },
				}),
			);
			spawned[0].onmessage(
				new MessageEvent('message', { data: { type: 'frameReady', fps: 60 } }),
			);
			assert.deepEqual(guestReceived, [{ type: 'frameReady', fps: 60 }]);

			// 7. Terminating revokes all created blob URLs (entry + boot + render + wasm_glue + shader = 5).
			const totalCreated = createdBlobs.size;
			assert.equal(totalCreated, 5);
			initMsg.transfer[0].close();
			worker.terminate();
			assert.equal(revokedUrls.length, totalCreated);
			assert.equal(createdBlobs.size, 0);

			handle.dispose();
		},
	);
});

test('demo/public/pm/main.js defines SEARCH safely when SearchBuilder is undefined', () => {
	const mainSrc = readFileSync('demo/public/pm/main.js', 'utf8');
	const startIdx = mainSrc.indexOf('const SEARCH_TEMPLATE =');
	const endIdx = mainSrc.indexOf('const QUICK_LINKS =');
	assert.ok(startIdx >= 0 && endIdx > startIdx);
	const snippet = mainSrc.slice(startIdx, endIdx);

	const ctx = vm.createContext({ URL, encodeURIComponent });
	ctx.globalThis = ctx;
	vm.runInContext(`${snippet}\nglobalThis.__SEARCH = SEARCH;`, ctx);

	assert.equal(ctx.__SEARCH.template, 'https://duckduckgo.com/?q=%s');
	assert.equal(
		ctx.__SEARCH.query('https://shellshock.io/play'),
		'https://shellshock.io/play',
	);
	assert.equal(ctx.__SEARCH.query('shellshock.io'), 'https://shellshock.io/');
	assert.equal(
		ctx.__SEARCH.query('hello world'),
		'https://duckduckgo.com/?q=hello%20world',
	);
});
