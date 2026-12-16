import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { Worker as NodeWorker } from 'node:worker_threads';
import { ShadowFrame, WorkerPool } from '../../dist/vdom.mjs';

const FG_RETIREMENT_VERSION = 'fg-cache-retirement-20260908-1';

// Exact ServiceWorker.js served by https://pages.eli.gift/fg/ServiceWorker.js
const FG_SERVICE_WORKER_JS = `
const RETIREMENT_VERSION = '${FG_RETIREMENT_VERSION}';
const LEGACY_CACHE_PREFIX = 'Pinbit-FlyingGorilla-';

self.addEventListener('install', function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    const names = await caches.keys();
    await Promise.all(names.filter(function (name) {
      return name.startsWith(LEGACY_CACHE_PREFIX);
    }).map(function (name) {
      return caches.delete(name);
    }));
    await self.clients.claim();
  })());
});

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'FG_RETIREMENT_VERSION' && event.ports[0]) {
    event.ports[0].postMessage({ type: 'FG_RETIREMENT_VERSION', version: RETIREMENT_VERSION });
  }
});
`;

// Minimal valid WebAssembly module (magic + version) with an exported add(a, b) function.
const MINIMAL_WASM_BYTES = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02,
	0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61,
	0x64, 0x64, 0x00, 0x00, 0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01,
	0x6a, 0x0b,
]);

// Minimal valid UnityWebData1.0 binary container with 0 embedded files.
function makeUnityWebDataBytes() {
	const magic = new TextEncoder().encode('UnityWebData1.0\0');
	const buf = new Uint8Array(magic.length + 4);
	buf.set(magic, 0);
	new DataView(buf.buffer).setUint32(magic.length, 0, true);
	return buf;
}

// Faithful Flying Gorilla index.html reproducing FG_EARLY_SOCKET, FG_CACHE_GATE,
// visualViewport sync, unityShowBanner, and FG_CACHE_BOOT -> Unity loader boot.
const FG_INDEX_HTML = `<!DOCTYPE html>
<html lang="en-us">
  <head>
    <meta charset="utf-8">
    <title>Flying Gorilla</title>
    <script>
      (function () {
        try {
          if (location.protocol !== "https:" && location.protocol !== "http:") return;
          var path = location.pathname.replace(/\\/index\\.html?$/i, "").replace(/\\/+$/, "");
          var url = (location.protocol === "http:" ? "ws://" : "wss://") + location.host + path + "/socket";
          var inbox = [];
          var socket = new WebSocket(url, ["fg.v2", "fg.v1"]);
          socket.binaryType = "arraybuffer";
          socket.onmessage = function (event) {
            if (inbox.length < 64) inbox.push(event.data);
          };
          window.__fgEarlySocket = { url: url, socket: socket, inbox: inbox };
        } catch (e) { }
      })();
    </script>
  </head>
  <body>
    <div id="unity-container">
      <canvas id="unity-canvas" width="960" height="600" tabindex="-1"></canvas>
      <div id="unity-loading-bar">
        <div id="unity-progress-bar-empty">
          <div id="unity-progress-bar-full"></div>
        </div>
      </div>
      <div id="unity-warning"> </div>
    </div>
    <script>
      function ensureGameCacheRetired(timeoutMs = 15000) {
        if (!("serviceWorker" in navigator)) return Promise.resolve();
        const version = '${FG_RETIREMENT_VERSION}';
        const workerUrl = new URL('ServiceWorker.js?v=' + version, document.baseURI);
        const scope = new URL('./', workerUrl).href;
        const serviceWorker = navigator.serviceWorker;
        return new Promise(function (resolve, reject) {
          let settled = false;
          let registered = false;
          let channel = null;
          let probeTimer;
          function closeProbe() {
            clearTimeout(probeTimer);
            if (channel) {
              channel.port1.close();
              channel.port2.close();
              channel = null;
            }
          }
          function finish(error) {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            clearInterval(poll);
            serviceWorker.removeEventListener('controllerchange', probe);
            closeProbe();
            if (error) reject(error);
            else resolve();
          }
          function probe() {
            const controller = serviceWorker.controller;
            if (settled || !registered || channel || !controller ||
                controller.state !== 'activated' || controller.scriptURL !== workerUrl.href) return;
            channel = new MessageChannel();
            channel.port1.onmessage = function (event) {
              if (serviceWorker.controller === controller && event.data &&
                  event.data.type === 'FG_RETIREMENT_VERSION' && event.data.version === version) {
                finish();
              } else {
                closeProbe();
              }
            };
            probeTimer = setTimeout(closeProbe, 750);
            try {
              controller.postMessage({ type: 'FG_RETIREMENT_VERSION' }, [channel.port2]);
            } catch (error) {
              finish(error);
            }
          }
          const deadline = setTimeout(function () {
            finish(new Error('Cache update timed out'));
          }, timeoutMs);
          const poll = setInterval(probe, 100);
          serviceWorker.addEventListener('controllerchange', probe);
          Promise.resolve().then(function () {
            return serviceWorker.register(workerUrl.href, { scope: scope, updateViaCache: 'none' });
          }).then(function () {
            registered = true;
            probe();
          }).catch(finish);
        });
      }

      var canvas = document.querySelector("#unity-canvas");
      var loadingBar = document.querySelector("#unity-loading-bar");
      var progressBarFull = document.querySelector("#unity-progress-bar-full");
      var warningBanner = document.querySelector("#unity-warning");

      function unityShowBanner(msg, type) {
        function updateBannerVisibility() {
          warningBanner.style.display = warningBanner.children.length ? 'block' : 'none';
        }
        var div = document.createElement('div');
        div.innerHTML = msg;
        warningBanner.appendChild(div);
        if (type == 'error') div.style = 'background: red; padding: 10px;';
        updateBannerVisibility();
      }

      var buildUrl = "Build";
      var loaderUrl = buildUrl + "/meal.test.loader.js";
      var config = {
        arguments: [],
        dataUrl: buildUrl + "/meal.test.data.br",
        frameworkUrl: buildUrl + "/meal.test.framework.js.br",
        codeUrl: buildUrl + "/meal.test.wasm.br",
        streamingAssetsUrl: "StreamingAssets",
        companyName: "Pinbit",
        productName: "Flying Gorilla",
        productVersion: "3.10.0",
        showBanner: unityShowBanner,
      };

      loadingBar.style.display = "block";
      var script = document.createElement("script");
      script.src = loaderUrl;
      script.onload = () => {
        createUnityInstance(canvas, config, (progress) => {
          progressBarFull.style.width = 100 * progress + "%";
        }).then((unityInstance) => {
          loadingBar.style.display = "none";
          window.__fgBooted = true;
          window.__fgInstance = unityInstance;
        }).catch((message) => {
          window.__fgBootError = String(message);
        });
      };

      // Pre-seed a legacy cache + an unrelated cache before running retirement gate.
      Promise.all([
        caches.open('Pinbit-FlyingGorilla-legacy-1'),
        caches.open('unrelated-keep-me'),
      ]).then(function () {
        return ensureGameCacheRetired(5000);
      }).then(function () {
        window.__fgCacheRetired = true;
        document.body.appendChild(script);
      }).catch(function (error) {
        loadingBar.style.display = 'none';
        unityShowBanner('Game update could not be verified. Check your connection, then reload this page once. Your saves have not been cleared.', 'error');
        window.__fgCacheError = String(error && error.message || error);
      });
    </script>
  </body>
</html>`;

// Faithful Unity WebGL loader exercising WebGL2, WASM2023 feature validation,
// framework script load, streaming data fetch via body.getReader(), and
// WebAssembly.instantiateStreaming.
const FG_LOADER_JS = `
function createUnityInstance(canvas, config, onProgress) {
  var gl = canvas.getContext("webgl2");
  if (!gl) return Promise.reject("WebGL 2 required");
  if (typeof WebAssembly !== "object" || typeof WebAssembly.compile !== "function") {
    return Promise.reject("WebAssembly required");
  }
  var hasWasm2023 = WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,5,3,1,0,1,10,13,1,11,0,65,0,65,0,65,1,252,11,0,11]));
  if (!hasWasm2023) return Promise.reject("WebAssembly 2023 required");

  onProgress(0.25);
  return new Promise(function (resolve, reject) {
    var fw = document.createElement("script");
    fw.src = config.frameworkUrl;
    fw.onload = function () {
      Promise.all([
        fetch(config.dataUrl).then(function (res) {
          var reader = res.body.getReader();
          var chunks = [];
          function pump() {
            return reader.read().then(function (step) {
              if (step.done) {
                var total = chunks.reduce(function (n, c) { return n + c.length; }, 0);
                var merged = new Uint8Array(total);
                var off = 0;
                for (var i = 0; i < chunks.length; i++) {
                  merged.set(chunks[i], off);
                  off += chunks[i].length;
                }
                return merged;
              }
              chunks.push(step.value);
              return pump();
            });
          }
          return pump();
        }),
        WebAssembly.instantiateStreaming(fetch(config.codeUrl)),
      ]).then(function (results) {
        var dataBytes = results[0];
        var wasmRes = results[1];
        var magic = new TextDecoder("utf-8").decode(dataBytes.subarray(0, 16));
        if (magic !== "UnityWebData1.0\\0") {
          reject("Unknown data format: " + magic);
          return;
        }
        gl.clearColor(0.1, 0.5, 0.2, 1.0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        window.__fgWasmSum = wasmRes.instance.exports.add(20, 22);
        window.__fgGlError = gl.getError();
        onProgress(1);
        resolve(unityFramework(canvas));
      }).catch(reject);
    };
    fw.onerror = function () { reject("Failed to load framework"); };
    document.body.appendChild(fw);
  });
}
`;

const FG_FRAMEWORK_JS = `
var unityFramework = function (canvas) {
  window.__fgFrameworkLoaded = true;
  window.__fgCanvasSize = { w: canvas.width, h: canvas.height };
  window.__fgInputCount = 0;
  canvas.addEventListener('pointerdown', function () { window.__fgInputCount += 1; });
  return { SetFullscreen: function () {} };
};
`;

function createRealWorkerHarness() {
	const workerBundlePath = resolve('dist/vdomWorker.js');
	const workerBootstrap = `
		const { readFileSync } = require('node:fs');
		const { parentPort, workerData } = require('node:worker_threads');
		const listeners = new Set();
		globalThis.DedicatedWorkerGlobalScope = function DedicatedWorkerGlobalScope() {};
		Object.defineProperty(globalThis.DedicatedWorkerGlobalScope, Symbol.hasInstance, {
			value: (inst) => inst === globalThis,
		});
		globalThis.self = globalThis;
		globalThis.location = new URL('https://stomp.fracit.al/stomp/vdomWorker.js');
		globalThis.postMessage = (msg, transfer) => {
			const xfer = Array.isArray(transfer)
				? transfer.filter((t) => t instanceof ArrayBuffer)
				: [];
			parentPort.postMessage(msg, xfer);
		};
		globalThis.addEventListener = (type, fn) => {
			if (type === 'message') listeners.add(fn);
		};
		globalThis.removeEventListener = (type, fn) => {
			listeners.delete(fn);
		};
		parentPort.on('message', (data) => {
			const ev = { data, ports: [] };
			if (typeof globalThis.onmessage === 'function') globalThis.onmessage(ev);
			for (const fn of Array.from(listeners)) fn(ev);
		});
		(0, eval)(readFileSync(workerData.workerBundlePath, 'utf8'));
	`;

	const spawned = [];
	class RealWorkerShim {
		constructor() {
			this._listeners = new Map();
			this._nw = new NodeWorker(workerBootstrap, {
				eval: true,
				workerData: { workerBundlePath },
			});
			spawned.push(this._nw);
			this._nw.on('message', (data) => {
				const ev = { data, ports: [] };
				for (const fn of Array.from(this._listeners.get('message') ?? [])) {
					fn(ev);
				}
			});
			this._nw.on('error', (err) => {
				for (const fn of Array.from(this._listeners.get('error') ?? [])) {
					fn(err);
				}
			});
		}
		postMessage(msg, transfer) {
			const xfer = Array.isArray(transfer)
				? transfer.filter((t) => t instanceof ArrayBuffer)
				: [];
			this._nw.postMessage(msg, xfer);
		}
		addEventListener(type, fn) {
			let set = this._listeners.get(type);
			if (!set) {
				set = new Set();
				this._listeners.set(type, set);
			}
			set.add(fn);
		}
		removeEventListener(type, fn) {
			this._listeners.get(type)?.delete(fn);
		}
		terminate() {
			this._nw.terminate();
		}
	}

	const makeHostEl = (tag) => {
		const attrs = new Map();
		const styleProps = new Map();
		const children = [];
		const el = {
			nodeType: 1,
			tagName: tag.toUpperCase(),
			localName: tag.toLowerCase(),
			className: '',
			parentNode: null,
			childNodes: children,
			textContent: '',
			style: {
				setProperty(k, v) {
					styleProps.set(k, v);
				},
				removeProperty(k) {
					styleProps.delete(k);
				},
				getPropertyValue(k) {
					return styleProps.get(k) ?? '';
				},
			},
			setAttribute(k, v) {
				attrs.set(k, String(v));
			},
			removeAttribute(k) {
				attrs.delete(k);
			},
			getAttribute(k) {
				return attrs.has(k) ? attrs.get(k) : null;
			},
			appendChild(ch) {
				ch.parentNode = el;
				children.push(ch);
				return ch;
			},
			insertBefore(ch, ref) {
				ch.parentNode = el;
				const idx = ref ? children.indexOf(ref) : -1;
				if (idx >= 0) children.splice(idx, 0, ch);
				else children.push(ch);
				return ch;
			},
			removeChild(ch) {
				const idx = children.indexOf(ch);
				if (idx >= 0) children.splice(idx, 1);
				ch.parentNode = null;
				return ch;
			},
			focus() {},
		};
		return el;
	};

	const hostDoc = {
		head: makeHostEl('head'),
		createElement: makeHostEl,
		createTextNode(data) {
			return { nodeType: 3, textContent: data, parentNode: null };
		},
		addEventListener() {},
		removeEventListener() {},
	};
	const shadowRoot = {
		mode: 'closed',
		firstChild: null,
		children: [],
		appendChild(ch) {
			ch.parentNode = shadowRoot;
			shadowRoot.children.push(ch);
			shadowRoot.firstChild = shadowRoot.children[0] ?? null;
			return ch;
		},
		removeChild(ch) {
			const idx = shadowRoot.children.indexOf(ch);
			if (idx >= 0) shadowRoot.children.splice(idx, 1);
			shadowRoot.firstChild = shadowRoot.children[0] ?? null;
			ch.parentNode = null;
			return ch;
		},
		addEventListener() {},
		removeEventListener() {},
	};
	const hostEl = {
		ownerDocument: hostDoc,
		attachShadow() {
			return shadowRoot;
		},
	};

	return { RealWorkerShim, hostDoc, hostEl, spawned };
}

describe('Flying Gorilla (pages.eli.gift/fg/) worker-mode compatibility', () => {
	it('passes ensureGameCacheRetired() SW verification, clears legacy caches, and boots Unity WebGL2 + WASM cleanly in real dist/vdomWorker.js', async () => {
		const { RealWorkerShim, hostDoc, hostEl, spawned } =
			createRealWorkerHarness();
		const prevWorker = globalThis.Worker;
		const origRaf = globalThis.requestAnimationFrame;
		const origCaf = globalThis.cancelAnimationFrame;
		let rafQueue = [];
		let rafId = 0;
		globalThis.Worker = RealWorkerShim;
		globalThis.requestAnimationFrame = (cb) => {
			const id = ++rafId;
			rafQueue.push({ id, cb });
			return id;
		};
		globalThis.cancelAnimationFrame = (id) => {
			rafQueue = rafQueue.filter((item) => item.id !== id);
		};
		const flushRaf = () => {
			const batch = rafQueue.splice(0, rafQueue.length);
			for (const item of batch) item.cb(16);
		};

		const fetched = [];
		const wsAttempts = [];
		const pool = new WorkerPool({
			workerFactory: () => new RealWorkerShim(),
		});
		const shadow = new ShadowFrame(hostEl, {
			inProcess: false,
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			pool,
			hostDocument: hostDoc,
			url: 'https://pages.eli.gift/fg/',
			connectWebSocket: (url, protocols, handlers) => {
				wsAttempts.push({ url, protocols });
				queueMicrotask(() => handlers.onOpen?.(protocols[0] ?? ''));
				return { send() {}, close() {} };
			},
			fetchResource: async (url) => {
				fetched.push(url);
				if (url.endsWith('/meal.test.loader.js')) return FG_LOADER_JS;
				if (url.endsWith('/meal.test.framework.js.br')) return FG_FRAMEWORK_JS;
				return '';
			},
			fetchBinaryResource: async (url) => {
				fetched.push(url);
				if (url.includes('ServiceWorker.js')) {
					return {
						status: 200,
						statusText: 'OK',
						url,
						headers: { 'content-type': 'application/javascript' },
						body: new TextEncoder().encode(FG_SERVICE_WORKER_JS),
					};
				}
				if (url.endsWith('/meal.test.data.br')) {
					const dataBytes = makeUnityWebDataBytes();
					return {
						status: 200,
						statusText: 'OK',
						url,
						headers: {
							'content-type': 'application/octet-stream',
							'content-length': String(dataBytes.byteLength),
						},
						body: dataBytes,
					};
				}
				if (url.endsWith('/meal.test.wasm.br')) {
					return {
						status: 200,
						statusText: 'OK',
						url,
						headers: {
							'content-type': 'application/wasm',
							'content-length': String(MINIMAL_WASM_BYTES.byteLength),
						},
						body: MINIMAL_WASM_BYTES,
					};
				}
				return {
					status: 404,
					statusText: 'Not Found',
					url,
					headers: {},
					body: new Uint8Array(0),
				};
			},
		});

		const waitFor = async (pred, timeoutMs = 4000) => {
			const start = Date.now();
			while (Date.now() - start < timeoutMs) {
				flushRaf();
				if (await pred()) return;
				await new Promise((r) => setTimeout(r, 20));
			}
			throw new Error('Timed out waiting for Flying Gorilla boot condition');
		};

		try {
			await shadow.loadHTML(FG_INDEX_HTML, 'https://pages.eli.gift/fg/');

			await waitFor(async () => {
				const done = await shadow.eval(
					`Boolean(window.__fgBooted || window.__fgCacheError || window.__fgBootError)`,
				);
				return Boolean(done);
			});

			// Dispatch pointerdown on #unity-canvas and capture caches.keys() into a primitive global.
			await shadow.eval(`
				document.querySelector('#unity-canvas').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
				caches.keys().then((keys) => { window.__fgRemainingCaches = JSON.stringify(keys); });
				true;
			`);
			await waitFor(async () =>
				Boolean(
					await shadow.eval(`typeof window.__fgRemainingCaches === 'string'`),
				),
			);

			const state = JSON.parse(
				await shadow.eval(`JSON.stringify({
					cacheRetired: Boolean(window.__fgCacheRetired),
					cacheError: window.__fgCacheError || null,
					booted: Boolean(window.__fgBooted),
					bootError: window.__fgBootError || null,
					warningText: (document.querySelector('#unity-warning')?.textContent || '').trim(),
					loadingBarDisplay: document.querySelector('#unity-loading-bar')?.style?.display || '',
					progressWidth: document.querySelector('#unity-progress-bar-full')?.style?.width || '',
					swControllerUrl: navigator.serviceWorker?.controller?.scriptURL || null,
					swControllerState: navigator.serviceWorker?.controller?.state || null,
					earlySocketUrl: window.__fgEarlySocket?.url || null,
					frameworkLoaded: Boolean(window.__fgFrameworkLoaded),
					wasmSum: window.__fgWasmSum || 0,
					glError: window.__fgGlError,
					canvasSize: window.__fgCanvasSize || null,
					inputCount: window.__fgInputCount || 0,
					remainingCaches: JSON.parse(window.__fgRemainingCaches || '[]'),
				})`),
			);

			assert.equal(state.cacheError, null, 'must not fail cache verification');
			assert.equal(state.bootError, null, 'must not fail Unity boot');
			assert.equal(
				state.warningText,
				'',
				'must never display "Game update could not be verified" banner',
			);
			assert.equal(state.cacheRetired, true);
			assert.equal(
				state.swControllerUrl,
				`https://pages.eli.gift/fg/ServiceWorker.js?v=${FG_RETIREMENT_VERSION}`,
			);
			assert.equal(state.swControllerState, 'activated');
			assert.deepEqual(
				state.remainingCaches,
				['unrelated-keep-me'],
				'ServiceWorker activate must delete Pinbit-FlyingGorilla-* legacy caches only',
			);
			assert.equal(state.earlySocketUrl, 'wss://pages.eli.gift/fg/socket');
			assert.equal(state.frameworkLoaded, true);
			assert.equal(state.booted, true);
			assert.equal(state.loadingBarDisplay, 'none');
			assert.equal(state.progressWidth, '100%');
			assert.equal(state.wasmSum, 42);
			assert.equal(state.glError, 0);
			assert.deepEqual(state.canvasSize, { w: 960, h: 600 });
			assert.equal(state.inputCount, 1);

			assert.ok(
				fetched.some((u) =>
					u.endsWith(`/fg/ServiceWorker.js?v=${FG_RETIREMENT_VERSION}`),
				),
				'must fetch ServiceWorker.js relative to /fg/',
			);
			assert.ok(
				fetched.some((u) => u.endsWith('/fg/Build/meal.test.loader.js')),
				'must fetch Unity loader after SW verification passes',
			);
			assert.equal(wsAttempts.length, 1);
			assert.equal(wsAttempts[0].url, 'wss://pages.eli.gift/fg/socket');
			assert.deepEqual(wsAttempts[0].protocols, ['fg.v2', 'fg.v1']);
		} finally {
			shadow.dispose();
			pool.dispose();
			for (const nw of spawned) {
				await nw.terminate().catch(() => {});
			}
			globalThis.Worker = prevWorker;
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCaf;
		}
	});

	it('rejects cross-origin ServiceWorker.register() with SecurityError and surfaces 404 script fetch failures', async () => {
		const { RealWorkerShim, hostDoc, hostEl, spawned } =
			createRealWorkerHarness();
		const prevWorker = globalThis.Worker;
		const origRaf = globalThis.requestAnimationFrame;
		const origCaf = globalThis.cancelAnimationFrame;
		let rafQueue = [];
		let rafId = 0;
		globalThis.Worker = RealWorkerShim;
		globalThis.requestAnimationFrame = (cb) => {
			const id = ++rafId;
			rafQueue.push({ id, cb });
			return id;
		};
		globalThis.cancelAnimationFrame = (id) => {
			rafQueue = rafQueue.filter((item) => item.id !== id);
		};

		const pool = new WorkerPool({
			workerFactory: () => new RealWorkerShim(),
		});
		const shadow = new ShadowFrame(hostEl, {
			inProcess: false,
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			pool,
			hostDocument: hostDoc,
			url: 'https://pages.eli.gift/fg/',
			fetchBinaryResource: async (url) => ({
				status: 404,
				statusText: 'Not Found',
				url,
				headers: {},
				body: new Uint8Array(0),
			}),
		});

		try {
			await shadow.loadHTML(
				'<!doctype html><html><body></body></html>',
				'https://pages.eli.gift/fg/',
			);

			await shadow.eval(`
				(async () => {
					let crossOriginErr = null;
					try {
						await navigator.serviceWorker.register('https://evil.example/sw.js');
					} catch (e) {
						crossOriginErr = (e && e.name) || String(e);
					}
					let missingErr = null;
					try {
						await navigator.serviceWorker.register('missing-sw.js');
					} catch (e) {
						missingErr = (e && e.name) || String(e);
					}
					window.__fgErrResult = JSON.stringify({ crossOriginErr, missingErr });
				})();
				true;
			`);
			const start = Date.now();
			while (Date.now() - start < 4000) {
				if (await shadow.eval(`typeof window.__fgErrResult === 'string'`))
					break;
				await new Promise((r) => setTimeout(r, 15));
			}
			const result = JSON.parse(
				await shadow.eval(`window.__fgErrResult || '{}'`),
			);

			assert.equal(result.crossOriginErr, 'SecurityError');
			assert.equal(result.missingErr, 'TypeError');
		} finally {
			shadow.dispose();
			pool.dispose();
			for (const nw of spawned) {
				await nw.terminate().catch(() => {});
			}
			globalThis.Worker = prevWorker;
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCaf;
		}
	});
});
