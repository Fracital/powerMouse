import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}w34-cf-early-postmsg-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	VdomWorkerRuntime,
	WIRE_OP,
	createShadowFrame,
	decodeWireFrame,
	encodeWireFrame,
	isWireFrame,
} = await import(pathToFileURL(bundlePath).href);

const FRAME_POST_MESSAGE_KIND = 'WIDGET_FRAME_POST_MESSAGE';

function createMockHostDocument() {
	let idCounter = 0;
	function makeStyle() {
		const map = new Map();
		return {
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val).split(';')) {
					const idx = part.indexOf(':');
					if (idx === -1) continue;
					const k = part.slice(0, idx).trim();
					const v = part.slice(idx + 1).trim();
					if (k) map.set(k, v);
				}
			},
			setProperty(name, value) {
				map.set(name, String(value));
			},
			removeProperty(name) {
				map.delete(name);
			},
			getPropertyValue(name) {
				return map.get(name) ?? '';
			},
		};
	}

	function makeNode(nodeType, tagName = '', namespaceURI = null) {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName ? String(tagName).toUpperCase() : '',
			localName: tagName ? String(tagName).toLowerCase() : '',
			namespaceURI,
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			ownerDocument: null,
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v));
			},
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				return this.childNodes.map((c) => c.textContent).join('');
			},
			set textContent(v) {
				const str = v === null || v === undefined ? '' : String(v);
				if (nodeType === 3 || nodeType === 8) {
					textVal = str;
				} else {
					this.childNodes.length = 0;
					if (str) {
						const t = makeNode(3);
						t.textContent = str;
						t.parentNode = this;
						this.childNodes.push(t);
					}
				}
			},
			setAttribute(name, value) {
				attrs.set(String(name).toLowerCase(), String(value));
			},
			removeAttribute(name) {
				attrs.delete(String(name).toLowerCase());
			},
			getAttribute(name) {
				const k = String(name).toLowerCase();
				return attrs.has(k) ? attrs.get(k) : null;
			},
			hasAttribute(name) {
				return attrs.has(String(name).toLowerCase());
			},
			appendChild(child) {
				if (child.parentNode && child.parentNode !== this) {
					const idx = child.parentNode.childNodes.indexOf(child);
					if (idx !== -1) child.parentNode.childNodes.splice(idx, 1);
				}
				child.parentNode = this;
				this.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return this.appendChild(child);
				if (child.parentNode) {
					const oldIdx = child.parentNode.childNodes.indexOf(child);
					if (oldIdx !== -1) child.parentNode.childNodes.splice(oldIdx, 1);
				}
				const idx = this.childNodes.indexOf(ref);
				child.parentNode = this;
				if (idx === -1) this.childNodes.push(child);
				else this.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) {
					this.childNodes.splice(idx, 1);
					child.parentNode = null;
				}
				return child;
			},
			remove() {
				if (this.parentNode) this.parentNode.removeChild(this);
			},
			attachShadow() {
				const sr = makeNode(11, '#shadow-root');
				sr.host = this;
				this.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type).add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
			querySelector() {
				return null;
			},
			querySelectorAll() {
				return [];
			},
			getBoundingClientRect() {
				return {
					left: 0,
					top: 0,
					right: 1280,
					bottom: 800,
					width: 1280,
					height: 800,
					x: 0,
					y: 0,
				};
			},
		};
		return node;
	}

	const head = makeNode(1, 'head');
	const body = makeNode(1, 'body');
	const doc = {
		head,
		body,
		createElement(tag) {
			const el = makeNode(1, tag);
			el.ownerDocument = doc;
			return el;
		},
		createElementNS(ns, tag) {
			const el = makeNode(1, tag, ns);
			el.ownerDocument = doc;
			return el;
		},
		createTextNode(text) {
			const t = makeNode(3);
			t.textContent = text;
			t.ownerDocument = doc;
			return t;
		},
		createComment(text) {
			const c = makeNode(8);
			c.textContent = text;
			c.ownerDocument = doc;
			return c;
		},
		createDocumentFragment() {
			const f = makeNode(11);
			f.ownerDocument = doc;
			return f;
		},
		addEventListener() {},
		removeEventListener() {},
	};
	return doc;
}

function createWorkerHarness(url = 'https://kits4beats.com/') {
	const frames = [];
	const runtime = new VdomWorkerRuntime({
		postMessage(msg) {
			if (isWireFrame(msg)) {
				frames.push(decodeWireFrame(msg));
			} else {
				frames.push(msg);
			}
		},
	});
	const tabId = 'w34-tab-1';
	runtime.handleMessage(
		encodeWireFrame(WIRE_OP.INIT, {
			tabId,
			url,
			viewportWidth: 1280,
			viewportHeight: 720,
		}),
	);
	runtime.handleMessage(
		encodeWireFrame(WIRE_OP.LOAD_HTML, {
			tabId,
			url,
			html: '<!doctype html><html><head></head><body><div id="mount"></div></body></html>',
		}),
	);
	frames.length = 0;

	let reqSeq = 0;
	const evalScript = (code) => {
		const requestId = ++reqSeq;
		runtime.handleMessage(
			encodeWireFrame(WIRE_OP.EVAL, {
				tabId,
				requestId,
				code,
			}),
		);
		const res = frames.find(
			(f) =>
				f?.opcode === WIRE_OP.EVAL_RESULT && f.payload?.requestId === requestId,
		);
		if (res?.payload?.error) {
			throw new Error(String(res.payload.error));
		}
		return res?.payload?.value;
	};

	return { runtime, frames, evalScript };
}

describe('Wave 34: Cloudflare/Turnstile early parent->child postMessage queueing + isConnected guard', () => {
	test('emitChildFrameCreate does not fire for iframe inside detached open/closed ShadowRoot until host connects', () => {
		const { runtime, frames, evalScript } =
			createWorkerHarness('https://voxiom.io/');
		try {
			const state = evalScript(`(() => {
				const closedHost = document.createElement('div');
				const closedSr = closedHost.attachShadow({ mode: 'closed' });
				const closedIframe = document.createElement('iframe');
				closedIframe.setAttribute('name', 'cf-closed');
				closedSr.appendChild(closedIframe);
				closedIframe.src = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile/closed';

				const openHost = document.createElement('div');
				const openSr = openHost.attachShadow({ mode: 'open' });
				const openIframe = document.createElement('iframe');
				openIframe.setAttribute('name', 'cf-open');
				openIframe.src = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile/open';
				openSr.appendChild(openIframe);

				globalThis.__hosts = { closedHost, openHost, closedIframe, openIframe };
				return JSON.stringify({
					closedConnectedBefore: closedIframe.isConnected,
					openConnectedBefore: openIframe.isConnected,
				});
			})()`);

			const parsedBefore = JSON.parse(state);
			assert.equal(parsedBefore.closedConnectedBefore, false);
			assert.equal(parsedBefore.openConnectedBefore, false);
			const createsBefore = frames.filter(
				(f) => f?.opcode === WIRE_OP.CHILD_FRAME_CREATE,
			);
			assert.equal(
				createsBefore.length,
				0,
				'detached ShadowRoot iframes must not emit CHILD_FRAME_CREATE before host connects',
			);

			// Connect both hosts and verify isConnected === true and CHILD_FRAME_CREATE fires cleanly.
			const connectedState = JSON.parse(
				evalScript(`(() => {
				const mount = document.getElementById('mount');
				mount.appendChild(globalThis.__hosts.closedHost);
				mount.appendChild(globalThis.__hosts.openHost);
				return JSON.stringify({
					closedConnectedAfter: globalThis.__hosts.closedIframe.isConnected,
					openConnectedAfter: globalThis.__hosts.openIframe.isConnected,
				});
			})()`),
			);

			assert.equal(connectedState.closedConnectedAfter, true);
			assert.equal(connectedState.openConnectedAfter, true);
			const createsAfter = frames.filter(
				(f) => f?.opcode === WIRE_OP.CHILD_FRAME_CREATE,
			);
			assert.equal(createsAfter.length, 2);
			assert.equal(createsAfter[0].payload.name, 'cf-closed');
			assert.equal(
				createsAfter[0].payload.src,
				'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile/closed',
			);
			assert.equal(createsAfter[1].payload.name, 'cf-open');
			assert.equal(
				createsAfter[1].payload.src,
				'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile/open',
			);
		} finally {
			runtime.dispose();
		}
	});

	test('early parent->child postMessage calls before CHILD_FRAME_CREATE are queued, cloned, and flushed FIFO on connect', () => {
		const { runtime, frames, evalScript } = createWorkerHarness(
			'https://kits4beats.com/',
		);
		try {
			// Obtain contentWindow while connected, detach (clears emitted state),
			// then call postMessage while !entry.emitted before re-attaching.
			evalScript(`(() => {
				const host = document.createElement('div');
				const sr = host.attachShadow({ mode: 'closed' });
				const iframe = document.createElement('iframe');
				iframe.setAttribute('name', 'cf-chl-widget-early');
				iframe.src = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile/widget';
				sr.appendChild(iframe);
				const mount = document.getElementById('mount');
				mount.appendChild(host);
				const cw = iframe.contentWindow;
				mount.removeChild(host);
				globalThis.__earlyHost = host;
				globalThis.__earlyCw = cw;
			})()`);

			// Clear frames from initial mount/unmount so we only observe the queued cycle.
			frames.length = 0;

			// Post 3 messages while host is detached (!entry.emitted).
			evalScript(`(() => {
				const payload1 = { source: 'cloudflare-challenge', seq: 1, tag: 'init' };
				globalThis.__earlyCw.postMessage(
					payload1,
					'https://challenges.cloudflare.com',
				);
				// Mutate payload after postMessage to confirm synchronous cloning.
				payload1.tag = 'mutated-after-post';
				globalThis.__earlyCw.postMessage(
					{ source: 'cloudflare-challenge', seq: 2, tag: 'params' },
					'https://challenges.cloudflare.com',
				);
				globalThis.__earlyCw.postMessage(
					{ source: 'cloudflare-challenge', seq: 3, tag: 'ready' },
					'*',
				);
			})()`);

			// Nothing emitted before host connects.
			assert.equal(
				frames.filter((f) => f?.opcode === WIRE_OP.CHILD_FRAME_CREATE).length,
				0,
			);
			assert.equal(
				frames.filter(
					(f) =>
						f?.opcode === WIRE_OP.CUSTOM &&
						f.payload?.kind === FRAME_POST_MESSAGE_KIND,
				).length,
				0,
				'messages posted before CHILD_FRAME_CREATE must stay queued until connect',
			);

			// Connecting the host emits CHILD_FRAME_CREATE first, then flushes the 3 queued messages FIFO.
			evalScript(
				`void document.getElementById('mount').appendChild(globalThis.__earlyHost);`,
			);

			const relevant = frames.filter(
				(f) =>
					f?.opcode === WIRE_OP.CHILD_FRAME_CREATE ||
					(f?.opcode === WIRE_OP.CUSTOM &&
						f.payload?.kind === FRAME_POST_MESSAGE_KIND),
			);
			assert.equal(relevant.length, 4);
			assert.equal(relevant[0].opcode, WIRE_OP.CHILD_FRAME_CREATE);
			const childNodeId = relevant[0].payload.nodeId;

			const flushed = relevant.slice(1).map((f) => ({
				nodeId: f.payload.nodeId,
				direction: f.payload.direction,
				targetOrigin: f.payload.targetOrigin,
				data: f.payload.data,
			}));
			assert.deepEqual(flushed, [
				{
					nodeId: childNodeId,
					direction: 'parent-to-child',
					targetOrigin: 'https://challenges.cloudflare.com',
					data: { source: 'cloudflare-challenge', seq: 1, tag: 'init' },
				},
				{
					nodeId: childNodeId,
					direction: 'parent-to-child',
					targetOrigin: 'https://challenges.cloudflare.com',
					data: { source: 'cloudflare-challenge', seq: 2, tag: 'params' },
				},
				{
					nodeId: childNodeId,
					direction: 'parent-to-child',
					targetOrigin: '*',
					data: { source: 'cloudflare-challenge', seq: 3, tag: 'ready' },
				},
			]);
		} finally {
			runtime.dispose();
		}
	});

	test('per-iframe early postMessage queue is bounded at 64 and cleared on iframe removal', () => {
		const { runtime, frames, evalScript } =
			createWorkerHarness('https://florr.io/');
		try {
			// 1. Bounded at 64 per iframe
			evalScript(`(() => {
				const host = document.createElement('div');
				const sr = host.attachShadow({ mode: 'closed' });
				const iframe = document.createElement('iframe');
				iframe.src = 'https://challenges.cloudflare.com/turnstile/bounded';
				sr.appendChild(iframe);
				const mount = document.getElementById('mount');
				mount.appendChild(host);
				const cw = iframe.contentWindow;
				mount.removeChild(host);
				globalThis.__boundedHost = host;
				globalThis.__boundedCw = cw;
			})()`);
			frames.length = 0;

			evalScript(`(() => {
				for (let i = 0; i < 80; i++) {
					globalThis.__boundedCw.postMessage(
						{ seq: i },
						'https://challenges.cloudflare.com',
					);
				}
			})()`);

			assert.equal(
				frames.filter(
					(f) =>
						f?.opcode === WIRE_OP.CUSTOM &&
						f.payload?.kind === FRAME_POST_MESSAGE_KIND,
				).length,
				0,
				'none of the 80 queued messages should emit before CHILD_FRAME_CREATE',
			);

			evalScript(
				`void document.getElementById('mount').appendChild(globalThis.__boundedHost);`,
			);

			const flushedBounded = frames.filter(
				(f) =>
					f?.opcode === WIRE_OP.CUSTOM &&
					f.payload?.kind === FRAME_POST_MESSAGE_KIND,
			);
			assert.equal(flushedBounded.length, 64, 'queue must be capped at 64');
			assert.equal(flushedBounded[0].payload.data.seq, 0);
			assert.equal(flushedBounded[63].payload.data.seq, 63);

			// 2. Navigation (LOAD_HTML) and shadow-host removal clear queued/emitted iframe state cleanly
			evalScript(`(() => {
				const host = document.createElement('div');
				const sr = host.attachShadow({ mode: 'closed' });
				const iframe = document.createElement('iframe');
				iframe.src = 'https://challenges.cloudflare.com/turnstile/removed';
				sr.appendChild(iframe);
				const mount = document.getElementById('mount');
				mount.appendChild(host);
				const cw = iframe.contentWindow;
				mount.removeChild(host);
				cw.postMessage({ stale: true }, 'https://challenges.cloudflare.com');
				globalThis.__remHost = host;
			})()`);

			const removes = frames.filter(
				(f) => f?.opcode === WIRE_OP.CHILD_FRAME_REMOVE,
			);
			assert.ok(
				removes.length >= 1,
				'removing a shadow host must emit CHILD_FRAME_REMOVE for its closed-shadow iframe',
			);

			// Reloading document clears pendingIFramePostMessages so no stale messages leak
			frames.length = 0;
			runtime.handleMessage(
				encodeWireFrame(WIRE_OP.LOAD_HTML, {
					tabId: 'w34-tab-1',
					url: 'https://florr.io/',
					html: '<!doctype html><html><body><div id="mount"></div></body></html>',
				}),
			);
			const staleMsgs = frames.filter(
				(f) =>
					f?.opcode === WIRE_OP.CUSTOM &&
					f.payload?.kind === FRAME_POST_MESSAGE_KIND,
			);
			assert.equal(
				staleMsgs.length,
				0,
				'queued messages must be cleared on navigation/reload',
			);
		} finally {
			runtime.dispose();
		}
	});

	test('ShadowFrame end-to-end: early parent->child postMessage + MessagePort handshake flushes FIFO to slow Turnstile child worker', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		let resolveChildHtml;
		const childHtmlPromise = new Promise((resolve) => {
			resolveChildHtml = resolve;
		});

		const sf = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://kits4beats.com/',
			fetchHtml: async (url) => {
				if (url.includes('challenges.cloudflare.com')) {
					return await childHtmlPromise;
				}
				return '<!doctype html><html><body></body></html>';
			},
		});

		try {
			sf.loadHTML(
				'<!doctype html><html><head></head><body><div id="turnstile-root"></div></body></html>',
				'https://kits4beats.com/',
			);
			await new Promise((r) => setTimeout(r, 20));

			// Parent creates closed ShadowRoot + Turnstile iframe, connects host, and immediately
			// sends early init + transferred MessagePort + port follow-up while child HTML fetch is pending.
			await sf.eval(`(() => {
				globalThis.__parentReceived = [];
				window.addEventListener('message', (ev) => {
					globalThis.__parentReceived.push({ origin: ev.origin, data: ev.data });
				});

				const host = document.createElement('div');
				const sr = host.attachShadow({ mode: 'closed' });
				const iframe = document.createElement('iframe');
				iframe.id = 'cf-chl-widget-e2e';
				iframe.src = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/widget';
				sr.appendChild(iframe);
				document.getElementById('turnstile-root').appendChild(host);

				const ch = new MessageChannel();
				ch.port1.onmessage = (ev) => {
					globalThis.__parentReceived.push({ via: 'port', data: ev.data });
				};

				// Early messages immediately after connecting (child fetchHtml is still unresolved!)
				iframe.contentWindow.postMessage(
					{ step: 1, kind: 'init' },
					'https://challenges.cloudflare.com',
					[ch.port2],
				);
				iframe.contentWindow.postMessage(
					{ step: 2, kind: 'config' },
					'https://challenges.cloudflare.com',
				);
				ch.port1.postMessage({ step: 3, kind: 'port-ping' });
			})()`);

			await new Promise((r) => setTimeout(r, 30));

			// Now resolve the slow Turnstile child HTML
			resolveChildHtml({
				url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/widget',
				html: `<!doctype html><html><body><script>
					const log = [];
					window.addEventListener('message', (ev) => {
						log.push({ kind: 'win', step: ev.data && ev.data.step, origin: ev.origin });
						if (ev.ports && ev.ports[0]) {
							const p = ev.ports[0];
							p.onmessage = (pev) => {
								log.push({ kind: 'port', step: pev.data && pev.data.step });
								p.postMessage({ ok: true, seen: log });
							};
						}
					});
				</script></body></html>`,
			});

			// Wait for child to load and complete the handshake
			let received = [];
			for (let i = 0; i < 40; i++) {
				await new Promise((r) => setTimeout(r, 25));
				received = JSON.parse(
					await sf.eval('JSON.stringify(globalThis.__parentReceived)'),
				);
				if (Array.isArray(received) && received.length > 0) break;
			}

			assert.equal(received.length, 1, 'parent must receive child port reply');
			assert.equal(received[0].via, 'port');
			assert.equal(received[0].data.ok, true);
			assert.deepEqual(received[0].data.seen, [
				{ kind: 'win', step: 1, origin: 'https://kits4beats.com' },
				{ kind: 'win', step: 2, origin: 'https://kits4beats.com' },
				{ kind: 'port', step: 3 },
			]);
		} finally {
			sf.dispose();
		}
	});

	test('ShadowFrame end-to-end: navigating existing about:blank iframe to Turnstile queues postMessage until new document loads', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		let resolveChildHtml;
		const childHtmlPromise = new Promise((resolve) => {
			resolveChildHtml = resolve;
		});

		const sf = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://voxiom.io/',
			fetchHtml: async (url) => {
				if (url.includes('challenges.cloudflare.com')) {
					return await childHtmlPromise;
				}
				return '<!doctype html><html><body></body></html>';
			},
		});

		try {
			sf.loadHTML(
				'<!doctype html><html><head></head><body><div id="slot"></div></body></html>',
				'https://voxiom.io/',
			);
			await new Promise((r) => setTimeout(r, 20));

			// Mount blank iframe first (child loads about:blank -> LOAD_STATE loading:false)
			await sf.eval(`(() => {
				globalThis.__navReplies = [];
				window.addEventListener('message', (ev) => {
					globalThis.__navReplies.push(ev.data);
				});
				const host = document.getElementById('slot');
				const sr = host.attachShadow({ mode: 'closed' });
				const iframe = document.createElement('iframe');
				sr.appendChild(iframe);
				globalThis.__navIframe = iframe;
			})()`);
			await new Promise((r) => setTimeout(r, 30));

			// Navigate iframe.src to Turnstile and immediately postMessage before fetchHtml resolves
			await sf.eval(`(() => {
				globalThis.__navIframe.src = 'https://challenges.cloudflare.com/turnstile/nav';
				globalThis.__navIframe.contentWindow.postMessage(
					{ hello: 'turnstile-after-nav' },
					'https://challenges.cloudflare.com',
				);
			})()`);
			await new Promise((r) => setTimeout(r, 30));

			resolveChildHtml({
				url: 'https://challenges.cloudflare.com/turnstile/nav',
				html: `<!doctype html><html><body><script>
					window.addEventListener('message', (ev) => {
						window.parent.postMessage({ ack: ev.data && ev.data.hello }, '*');
					});
				</script></body></html>`,
			});

			let replies = [];
			for (let i = 0; i < 40; i++) {
				await new Promise((r) => setTimeout(r, 25));
				replies = JSON.parse(
					await sf.eval('JSON.stringify(globalThis.__navReplies)'),
				);
				if (Array.isArray(replies) && replies.length > 0) break;
			}

			assert.deepEqual(replies, [{ ack: 'turnstile-after-nav' }]);
		} finally {
			sf.dispose();
		}
	});
});
