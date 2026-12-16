import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let realmMod;
let vdomMod;
let bridgeMod;
let cssMod;
let spoofMod;

// Minimal valid WebAssembly module (magic + version 1)
const MINIMAL_WASM = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-discord-reddit-dom-'));
	const realmOut = join(tempDir, 'realm.mjs');
	const vdomOut = join(tempDir, 'vdom.mjs');
	const indexOut = join(tempDir, 'vdomIndex.mjs');
	const spoofOut = join(tempDir, 'spoof.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: [resolve('src/realm/index.ts')],
			outfile: realmOut,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/vdom/VirtualDOM.ts')],
			outfile: vdomOut,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/vdom/index.ts')],
			outfile: indexOut,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/vdom/nativeSpoof.ts')],
			outfile: spoofOut,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
		}),
	]);

	const [rMod, vMod, idxMod, sMod] = await Promise.all([
		import(pathToFileURL(realmOut).href),
		import(pathToFileURL(vdomOut).href),
		import(pathToFileURL(indexOut).href),
		import(pathToFileURL(spoofOut).href),
	]);
	realmMod = rMod;
	vdomMod = vMod;
	bridgeMod = idxMod;
	cssMod = idxMod;
	spoofMod = sMod;
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function createCompartmentHarness(url, extraBridgeOptions = {}) {
	const origin = new URL(url).origin;
	const realm = new realmMod.StompRealm({
		isolationMode: 'compartment',
		allowSloppyScripts: true,
		url,
		origin,
	});
	const doc = new bridgeMod.VirtualDocument({ url });
	const styleEngine = new cssMod.ScopedStyleEngine('test-discord-reddit');
	const handle = bridgeMod.bindWorkerDomToRealm(realm, {
		doc,
		styleEngine,
		url,
		origin,
		...extraBridgeOptions,
	});
	return {
		realm,
		doc,
		dispose() {
			handle.dispose();
			realm.dispose();
			doc.dispose();
		},
	};
}

describe('Discord & Reddit Worker-DOM guest runtime fixes', () => {
	test('WebAssembly.instantiateStreaming & compileStreaming work with BridgeResponse and Cache instanceof holds for libdiscore', async () => {
		const h = createCompartmentHarness('https://discord.com/login', {
			binaryFetchFn: async (url) => ({
				status: url.includes('missing') ? 404 : 200,
				statusText: url.includes('missing') ? 'Not Found' : 'OK',
				url,
				headers: { 'content-type': 'application/wasm' },
				body: MINIMAL_WASM,
			}),
		});
		try {
			const result = await new Promise((resolveDone, rejectDone) => {
				h.realm.installGlobals((g) => {
					g.__done = (json) => resolveDone(JSON.parse(json));
					g.__fail = (msg) => rejectDone(new Error(msg));
				});
				h.realm.evaluate(`(async function() {
					try {
						const pRes = fetch('/assets/libdiscore.wasm');
						const instFromPromise = await WebAssembly.instantiateStreaming(pRes);
						const res2 = await fetch('/assets/libdiscore.wasm');
						const instFromRes = await WebAssembly.instantiateStreaming(res2, {});
						const modFromPromise = await WebAssembly.compileStreaming(
							fetch('/assets/libdiscore.wasm'),
						);
						let errStatus = '';
						try {
							await WebAssembly.instantiateStreaming(fetch('/assets/missing.wasm'));
						} catch (e) {
							errStatus = e instanceof TypeError ? e.message : String(e);
						}
						const expCache = await caches.open('experiments');
						__done(JSON.stringify({
							instFromPromiseOk: instFromPromise.instance instanceof WebAssembly.Instance,
							instFromResOk: instFromRes.instance instanceof WebAssembly.Instance,
							modFromPromiseOk: modFromPromise instanceof WebAssembly.Module,
							errStatus,
							cacheInstanceof: expCache instanceof Cache,
							cachesInstanceof: caches instanceof CacheStorage,
						}));
					} catch (e) {
						__fail(String(e) + '\\n' + (e && e.stack ? e.stack : ''));
					}
				})(); undefined;`);
			});

			assert.equal(result.instFromPromiseOk, true);
			assert.equal(result.instFromResOk, true);
			assert.equal(result.modFromPromiseOk, true);
			assert.match(result.errStatus, /404/);
			assert.equal(result.cacheInstanceof, true);
			assert.equal(result.cachesInstanceof, true);
		} finally {
			h.dispose();
		}
	});

	test('accessing DOMRectReadOnly/DOMPointReadOnly/DOMMatrixReadOnly never defines Object.prototype[Symbol.toStringTag] (chroma.js #0177a4)', () => {
		// Direct guard check in nativeSpoof.ts
		spoofMod.markNativePrototype(Object, 'Object');
		spoofMod.markNativeObject(Object.prototype, 'Object');
		assert.equal(
			Object.prototype.hasOwnProperty.call(
				Object.prototype,
				Symbol.toStringTag,
			),
			false,
		);
		assert.equal(Object.prototype.toString.call('#0177a4'), '[object String]');

		const h = createCompartmentHarness('https://discord.com/login');
		try {
			const res = JSON.parse(
				h.realm.evaluate(`(function() {
					// Trigger WorkerBrowserParityApis linkExistingParent(..., 'Object')
					const r = typeof DOMRectReadOnly;
					const p = typeof DOMPointReadOnly;
					const m = typeof DOMMatrixReadOnly;
					// Minimal chroma.js type() + hex autodetect check
					const classToType = {};
					for (const name of ['Boolean','Number','String','Function','Array','Date','RegExp','Undefined','Null']) {
						classToType['[object ' + name + ']'] = name.toLowerCase();
					}
					const chromaType = (x) => classToType[Object.prototype.toString.call(x)] || 'object';
					const hexAutodetect = (x) =>
						chromaType(x) === 'string' && [3,4,5,6,7,8,9].indexOf(x.length) >= 0 ? 'hex' : null;
					return JSON.stringify({
						ctors: [r, p, m],
						hasObjProtoTag: Object.prototype.hasOwnProperty.call(Object.prototype, Symbol.toStringTag),
						strTag: Object.prototype.toString.call('#0177a4'),
						arrTag: Object.prototype.toString.call([1, 2]),
						numTag: Object.prototype.toString.call(42),
						chromaDetected: hexAutodetect('#0177a4'),
					});
				})()`),
			);

			assert.deepEqual(res.ctors, ['function', 'function', 'function']);
			assert.equal(res.hasObjProtoTag, false);
			assert.equal(res.strTag, '[object String]');
			assert.equal(res.arrTag, '[object Array]');
			assert.equal(res.numTag, '[object Number]');
			assert.equal(res.chromaDetected, 'hex');
		} finally {
			h.dispose();
		}
	});

	test('HTMLFormElement.elements provides HTMLFormControlsCollection with namedItem(), RadioNodeList, and requestSubmit()', () => {
		const submitted = [];
		const h = createCompartmentHarness('https://www.reddit.com/login/', {
			onNavigate: (url, info) => {
				submitted.push({ url, info });
			},
		});
		try {
			h.doc.parseHTML(`<!doctype html><html><body>
				<form id="challenge" action="/login" method="post">
					<input type="hidden" name="solution" id="sol-id" value="">
					<input type="radio" name="choice" value="a" checked>
					<input type="radio" name="choice" value="b">
					<input type="image" name="imgbtn" src="/x.png">
					<button type="submit" id="go">Continue</button>
				</form>
			</body></html>`);

			const res = JSON.parse(
				h.realm.evaluate(`(function() {
					const form = document.getElementById('challenge');
					const els = form.elements;
					const solByName = els.namedItem('solution');
					const solById = els.namedItem('sol-id');
					const solByProp = els.solution;
					const missing = els.namedItem('does-not-exist');
					const imgExcluded = els.namedItem('imgbtn');
					const radios = els.namedItem('choice');
					const initialRadioVal = radios.value;
					radios.value = 'b';
					const updatedRadioVal = radios.value;

					solByName.value = 'proof-of-work-token';

					let submitEvents = 0;
					let wasCancelable = false;
					let sawSubmitterId = null;
					const cancelOnce = (ev) => {
						submitEvents++;
						wasCancelable = ev.cancelable;
						sawSubmitterId = ev.submitter ? ev.submitter.id : null;
						ev.preventDefault();
					};
					form.addEventListener('submit', cancelOnce);
					form.requestSubmit(document.getElementById('go'));
					const countAfterCancel = form._submissionCount;

					form.removeEventListener('submit', cancelOnce);
					form.addEventListener('submit', () => { submitEvents++; });
					form.requestSubmit();
					const countAfterAllow = form._submissionCount;

					return JSON.stringify({
						isCollection: els instanceof HTMLFormControlsCollection,
						length: els.length,
						indexedTag: els[0] && els[0].tagName,
						itemTag: els.item(0) && els.item(0).tagName,
						sameSol: solByName === solById && solByName === solByProp,
						solValue: solByName.value,
						missingIsNull: missing === null,
						imgExcludedIsNull: imgExcluded === null,
						radiosIsList: radios instanceof RadioNodeList,
						radiosLen: radios.length,
						initialRadioVal,
						updatedRadioVal,
						iterCount: Array.from(els).length,
						submitEvents,
						wasCancelable,
						sawSubmitterId,
						countAfterCancel,
						countAfterAllow,
					});
				})()`),
			);

			assert.equal(res.isCollection, true);
			assert.equal(res.length, 4);
			assert.equal(res.indexedTag, 'INPUT');
			assert.equal(res.itemTag, 'INPUT');
			assert.equal(res.sameSol, true);
			assert.equal(res.solValue, 'proof-of-work-token');
			assert.equal(res.missingIsNull, true);
			assert.equal(res.imgExcludedIsNull, true);
			assert.equal(res.radiosIsList, true);
			assert.equal(res.radiosLen, 2);
			assert.equal(res.initialRadioVal, 'a');
			assert.equal(res.updatedRadioVal, 'b');
			assert.equal(res.iterCount, 4);
			assert.equal(res.submitEvents, 2);
			assert.equal(res.wasCancelable, true);
			assert.equal(res.sawSubmitterId, 'go');
			assert.equal(res.countAfterCancel, 0);
			assert.equal(res.countAfterAllow, 1);
			assert.equal(submitted.length, 1);
			assert.match(submitted[0].info.body, /solution=proof-of-work-token/);
		} finally {
			h.dispose();
		}
	});

	test('raw VirtualElement <form> in VirtualDOM.ts also supports elements.namedItem() and requestSubmit()', () => {
		const doc = new vdomMod.VirtualDocument({
			url: 'https://www.reddit.com/login/',
		});
		try {
			doc.parseHTML(
				'<form id="f"><input name="solution" value=""><button type="submit">Go</button></form>',
			);
			const form = doc.getElementById('f');
			assert.ok(form);
			const sol = form.elements.namedItem('solution');
			assert.ok(sol);
			sol.value = 'abc123';
			assert.equal(form.elements.solution.value, 'abc123');
			assert.equal(form.elements.namedItem('nope'), null);

			let fired = false;
			let cancelable = false;
			form.addEventListener('submit', (ev) => {
				fired = true;
				cancelable = ev.cancelable;
			});
			form.requestSubmit();
			assert.equal(fired, true);
			assert.equal(cancelable, true);
		} finally {
			doc.dispose();
		}
	});
});
