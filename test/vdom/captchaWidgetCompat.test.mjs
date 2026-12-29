import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadWidgetBridgeModule() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-widget-bridge-'));
	const outFile = join(dir, 'workerWidgetBridge.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/vdom/workerWidgetBridge.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	return {
		mod,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

function createFakeElement(initialAttrs = {}) {
	const attrMap = new Map(Object.entries(initialAttrs));
	const styleMap = new Map();
	const parseStyle = (raw) => {
		styleMap.clear();
		for (const part of String(raw || '').split(';')) {
			const idx = part.indexOf(':');
			if (idx === -1) continue;
			const k = part.slice(0, idx).trim().toLowerCase();
			const v = part.slice(idx + 1).trim();
			if (k) styleMap.set(k, v);
		}
	};
	if (attrMap.has('style')) {
		parseStyle(attrMap.get('style'));
	}
	return {
		get attributes() {
			return Array.from(attrMap.entries()).map(([name, value]) => ({
				name,
				value,
			}));
		},
		getAttribute(name) {
			const k = String(name).toLowerCase();
			return attrMap.has(k) ? attrMap.get(k) : null;
		},
		setAttribute(name, value) {
			const k = String(name).toLowerCase();
			const v = String(value);
			attrMap.set(k, v);
			if (k === 'style') parseStyle(v);
		},
		removeAttribute(name) {
			const k = String(name).toLowerCase();
			attrMap.delete(k);
			if (k === 'style') styleMap.clear();
		},
		style: {
			get cssText() {
				return Array.from(styleMap.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				parseStyle(val);
				attrMap.set('style', this.cssText);
			},
			getPropertyValue(name) {
				return styleMap.get(String(name).toLowerCase()) ?? '';
			},
			setProperty(name, value) {
				styleMap.set(String(name).toLowerCase(), String(value));
				attrMap.set('style', this.cssText);
			},
			removeProperty(name) {
				const k = String(name).toLowerCase();
				const prev = styleMap.get(k) ?? '';
				styleMap.delete(k);
				attrMap.set('style', this.cssText);
				return prev;
			},
		},
	};
}

describe('CAPTCHA & Widget Bridge Compatibility (workerWidgetBridge)', async () => {
	const loaded = await loadWidgetBridgeModule();
	const {
		WIDGET_BRIDGE_KIND,
		WidgetPostMessageRelay,
		copyIframePresentationAttributes,
		matchesTargetOrigin,
		normalizeDimensionAttr,
		parsePostMessageArgs,
		preserveUrlFragment,
		syncIframePresentationAttribute,
	} = loaded.mod;

	test('preserveUrlFragment keeps hCaptcha hash intact when HTTP finalUrl strips it', () => {
		const requested =
			'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox&id=0xyz&host=accounts.hcaptcha.com&sitekey=a5f74b19';
		const httpFinal =
			'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html';
		assert.equal(preserveUrlFragment(requested, httpFinal), requested);
		assert.equal(
			preserveUrlFragment(
				requested,
				'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#override=1',
			),
			'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#override=1',
		);
		assert.equal(
			preserveUrlFragment(
				'https://www.google.com/recaptcha/api2/anchor?k=123',
				'https://www.google.com/recaptcha/api2/anchor?k=123',
			),
			'https://www.google.com/recaptcha/api2/anchor?k=123',
		);
	});

	test('copyIframePresentationAttributes preserves reCAPTCHA width/height and hCaptcha inline style', () => {
		// reCAPTCHA v2 anchor iframe uses HTML width="304" height="78" frameborder="0"
		const recapSrc = createFakeElement({
			width: '304',
			height: '78',
			frameborder: '0',
			scrolling: 'no',
			title: 'reCAPTCHA',
			name: 'a-1234',
		});
		const recapDst = createFakeElement({});
		copyIframePresentationAttributes(recapSrc, recapDst);
		assert.equal(recapDst.style.getPropertyValue('width'), '304px');
		assert.equal(recapDst.style.getPropertyValue('height'), '78px');
		assert.equal(recapDst.style.getPropertyValue('border'), '0');
		assert.equal(recapDst.style.getPropertyValue('overflow'), 'hidden');
		assert.equal(recapDst.getAttribute('title'), 'reCAPTCHA');
		assert.equal(recapDst.getAttribute('name'), 'a-1234');

		// hCaptcha checkbox iframe uses inline style="width: 302px; height: 76px; ..."
		const hcSrc = createFakeElement({
			style:
				'pointer-events: auto; background-color: rgba(255,255,255,0); border-radius: 4px; width: 302px; height: 76px; overflow: hidden;',
			title: 'Widget containing checkbox for hCaptcha security challenge',
		});
		const hcDst = createFakeElement({});
		copyIframePresentationAttributes(hcSrc, hcDst);
		assert.equal(hcDst.style.getPropertyValue('width'), '302px');
		assert.equal(hcDst.style.getPropertyValue('height'), '76px');
		assert.equal(hcDst.style.getPropertyValue('display'), '');

		// Dynamic attribute update after mount (e.g. width/height set later)
		const dynDst = createFakeElement({});
		syncIframePresentationAttribute(dynDst, 'width', '300');
		syncIframePresentationAttribute(dynDst, 'height', '65');
		assert.equal(dynDst.style.getPropertyValue('width'), '300px');
		assert.equal(dynDst.style.getPropertyValue('height'), '65px');
		assert.equal(normalizeDimensionAttr('100%'), '100%');
	});

	test('parsePostMessageArgs and matchesTargetOrigin follow WHATWG HTML spec', () => {
		assert.throws(() => parsePostMessageArgs(''), SyntaxError);
		assert.throws(() => parsePostMessageArgs('not-a-url'), SyntaxError);
		assert.deepEqual(
			parsePostMessageArgs('https://challenges.cloudflare.com/turnstile'),
			{
				targetOrigin: 'https://challenges.cloudflare.com',
				transfer: [],
			},
		);
		assert.equal(
			matchesTargetOrigin(
				'https://newassets.hcaptcha.com',
				'https://accounts.hcaptcha.com',
				'https://newassets.hcaptcha.com',
			),
			true,
		);
		assert.equal(
			matchesTargetOrigin(
				'https://other.example',
				'https://accounts.hcaptcha.com',
				'https://newassets.hcaptcha.com',
			),
			false,
		);
		assert.equal(
			matchesTargetOrigin(
				'/',
				'https://www.google.com',
				'https://www.google.com',
			),
			true,
		);
		assert.equal(
			matchesTargetOrigin(
				'/',
				'https://www.google.com',
				'https://challenges.cloudflare.com',
			),
			false,
		);
	});

	test('WidgetPostMessageRelay bridges cross-origin postMessage and MessageChannel ports bidirectionally', async () => {
		const parentOrigin = 'https://demo.turnstile.workers.dev';
		const childOrigin = 'https://challenges.cloudflare.com';
		const childNodeId = 42;

		const childReceived = [];
		const parentReceived = [];

		let childRelayRef = null;
		const parentRelay = new WidgetPostMessageRelay({
			ownerId: 'parent-tab',
			sendEnvelope: (env) => {
				queueMicrotask(() => {
					if (!childRelayRef) return;
					if (env.kind === WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE) {
						const res = childRelayRef.receiveFramePostMessage(env, childOrigin);
						if (res.deliver) childReceived.push(res);
					} else {
						childRelayRef.handlePortEnvelope(env);
					}
				});
			},
		});

		const childRelay = new WidgetPostMessageRelay({
			ownerId: 'child-tab',
			sendEnvelope: (env) => {
				queueMicrotask(() => {
					if (env.kind === WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE) {
						const res = parentRelay.receiveFramePostMessage(env, parentOrigin);
						if (res.deliver) parentReceived.push(res);
					} else {
						parentRelay.handlePortEnvelope(env);
					}
				});
			},
		});
		childRelayRef = childRelay;

		// Import VirtualMessageChannel from dist/vdom.mjs for a real MessageChannel test
		const { VirtualMessageChannel } = await import('../../dist/vdom.mjs');
		const ch = new VirtualMessageChannel();
		const port1Msgs = [];
		ch.port1.onmessage = (ev) => port1Msgs.push(ev.data);

		// Parent posts init message with transferred port2 (like reCAPTCHA & Turnstile)
		parentRelay.sendFramePostMessage({
			direction: 'parent-to-child',
			nodeId: childNodeId,
			message: { event: 'init', widgetId: 'w1' },
			sourceOrigin: parentOrigin,
			targetOriginOrOptions: childOrigin,
			transfer: [ch.port2],
		});

		// Parent also sends a message on port1 immediately before child sets onmessage
		ch.port1.postMessage({ ping: 1 });

		const initDeadline = Date.now() + 2000;
		while (childReceived.length === 0 && Date.now() < initDeadline) {
			await new Promise((r) => setTimeout(r, 15));
		}

		assert.equal(childReceived.length, 1);
		assert.equal(childReceived[0].origin, parentOrigin);
		assert.deepEqual(childReceived[0].data, { event: 'init', widgetId: 'w1' });
		assert.equal(childReceived[0].ports.length, 1);

		const childPort = childReceived[0].ports[0];
		const childPortMsgs = [];
		childPort.onmessage = (ev) => {
			childPortMsgs.push(ev.data);
			childPort.postMessage({ pong: ev.data.ping + 1 });
		};

		// Child also replies via window.parent.postMessage
		childRelay.sendFramePostMessage({
			direction: 'child-to-parent',
			nodeId: childNodeId,
			message: { source: 'cloudflare-challenge', event: 'resize', height: 65 },
			sourceOrigin: childOrigin,
			targetOriginOrOptions: parentOrigin,
		});

		const replyDeadline = Date.now() + 2000;
		while (
			(childPortMsgs.length === 0 ||
				port1Msgs.length === 0 ||
				parentReceived.length === 0) &&
			Date.now() < replyDeadline
		) {
			await new Promise((r) => setTimeout(r, 15));
		}

		assert.deepEqual(childPortMsgs, [{ ping: 1 }]);
		assert.deepEqual(port1Msgs, [{ pong: 2 }]);
		assert.equal(parentReceived.length, 1);
		assert.equal(parentReceived[0].origin, childOrigin);
		assert.deepEqual(parentReceived[0].data, {
			source: 'cloudflare-challenge',
			event: 'resize',
			height: 65,
		});

		parentRelay.dispose();
		childRelay.dispose();
		loaded.cleanup();
	});

	test('createShadowFrame bridges cross-origin parent <-> child postMessage, MessageChannel, and location.hash', async () => {
		const { createShadowFrame } = await import('../../dist/vdom.mjs');

		function makeMockHostDoc() {
			const makeStyle = () => {
				const map = new Map();
				return {
					get cssText() {
						return Array.from(map.entries())
							.map(([k, v]) => `${k}: ${v}`)
							.join('; ');
					},
					set cssText(val) {
						map.clear();
						for (const part of String(val || '').split(';')) {
							const idx = part.indexOf(':');
							if (idx === -1) continue;
							const k = part.slice(0, idx).trim().toLowerCase();
							const v = part.slice(idx + 1).trim();
							if (k) map.set(k, v);
						}
					},
					setProperty(k, v) {
						map.set(String(k).toLowerCase(), String(v));
					},
					removeProperty(k) {
						map.delete(String(k).toLowerCase());
					},
					getPropertyValue(k) {
						return map.get(String(k).toLowerCase()) ?? '';
					},
				};
			};
			const makeNode = (nodeType, tagName = '') => {
				const attrs = new Map();
				const style = makeStyle();
				let text = '';
				const node = {
					nodeType,
					tagName: tagName ? tagName.toUpperCase() : '',
					localName: tagName ? tagName.toLowerCase() : '',
					parentNode: null,
					childNodes: [],
					style,
					shadowRoot: null,
					ownerDocument: null,
					get attributes() {
						return Array.from(attrs.entries()).map(([name, value]) => ({
							name,
							value,
						}));
					},
					get textContent() {
						if (nodeType === 3) return text;
						return this.childNodes.map((c) => c.textContent).join('');
					},
					set textContent(v) {
						text = String(v ?? '');
					},
					setAttribute(k, v) {
						const lk = String(k).toLowerCase();
						attrs.set(lk, String(v));
						if (lk === 'style') style.cssText = String(v);
					},
					getAttribute(k) {
						const lk = String(k).toLowerCase();
						return attrs.has(lk) ? attrs.get(lk) : null;
					},
					removeAttribute(k) {
						attrs.delete(String(k).toLowerCase());
					},
					appendChild(c) {
						if (c.parentNode) c.parentNode.removeChild(c);
						c.parentNode = this;
						this.childNodes.push(c);
						return c;
					},
					insertBefore(c, ref) {
						if (!ref) return this.appendChild(c);
						if (c.parentNode) c.parentNode.removeChild(c);
						const idx = this.childNodes.indexOf(ref);
						c.parentNode = this;
						if (idx === -1) this.childNodes.push(c);
						else this.childNodes.splice(idx, 0, c);
						return c;
					},
					removeChild(c) {
						const idx = this.childNodes.indexOf(c);
						if (idx !== -1) {
							this.childNodes.splice(idx, 1);
							c.parentNode = null;
						}
						return c;
					},
					contains(other) {
						let cur = other;
						while (cur) {
							if (cur === this) return true;
							cur = cur.parentNode;
						}
						return false;
					},
					addEventListener() {},
					removeEventListener() {},
					attachShadow({ mode }) {
						const sr = makeNode(11);
						sr.mode = mode;
						sr.host = this;
						sr.adoptedStyleSheets = [];
						this.shadowRoot = sr;
						return sr;
					},
				};
				return node;
			};
			const hostDoc = {
				createElement(tag) {
					const el = makeNode(1, tag);
					el.ownerDocument = hostDoc;
					return el;
				},
				createElementNS(_ns, tag) {
					const el = makeNode(1, tag);
					el.ownerDocument = hostDoc;
					return el;
				},
				createTextNode(t) {
					const n = makeNode(3);
					n.textContent = t;
					n.ownerDocument = hostDoc;
					return n;
				},
				createDocumentFragment() {
					const f = makeNode(11);
					f.ownerDocument = hostDoc;
					return f;
				},
				addEventListener() {},
				removeEventListener() {},
			};
			return hostDoc;
		}

		const hostDoc = makeMockHostDoc();
		const hostEl = hostDoc.createElement('div');
		const frame = createShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://accounts.hcaptcha.com/demo',
			fetchHtml: async (targetUrl) => {
				// Simulate HTTP server stripping #fragment in response URL
				const stripped = targetUrl.split('#')[0];
				if (stripped.includes('hcaptcha.html')) {
					return {
						url: stripped,
						html: `<!doctype html><html><body><script>
							window.addEventListener('message', function(ev) {
								if (ev.data && ev.data.cmd === 'init' && ev.ports && ev.ports[0]) {
									var p = ev.ports[0];
									p.onmessage = function(pe) {
										p.postMessage({ echo: pe.data.v + 1, hash: location.hash });
									};
									ev.source.postMessage({ ready: true, hash: location.hash, parentOrigin: ev.origin }, ev.origin);
								}
							});
						</script></body></html>`,
					};
				}
				return {
					url: stripped,
					html: '<!doctype html><html><body></body></html>',
				};
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><body>
					<div id="mount"></div>
					<script>
						window.__log = [];
						window.addEventListener('message', function(ev) {
							window.__log.push({ origin: ev.origin, data: ev.data, sameSource: ev.source === window.__f.contentWindow });
						});
						var f = document.createElement('iframe');
						f.width = '304';
						f.height = '78';
						f.src = 'https://newassets.hcaptcha.com/static/hcaptcha.html#frame=checkbox&sitekey=abc';
						window.__f = f;
						document.getElementById('mount').appendChild(f);
						f.addEventListener('load', function() {
							var ch = new MessageChannel();
							ch.port1.onmessage = function(pe) { window.__portReply = pe.data; };
							f.contentWindow.postMessage({ cmd: 'init' }, 'https://newassets.hcaptcha.com', [ch.port2]);
							ch.port1.postMessage({ v: 41 });
						});
					</script>
				</body></html>`,
				'https://accounts.hcaptcha.com/demo',
			);

			let parsed = { log: [], portReply: undefined };
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 25));
				frame.viewport.flush();
				const raw = await frame.eval(
					'JSON.stringify({ log: window.__log, portReply: window.__portReply })',
				);
				parsed = JSON.parse(raw);
				if (parsed.log.length > 0 && parsed.portReply !== undefined) break;
			}
			assert.equal(parsed.log.length, 1);
			assert.equal(parsed.log[0].origin, 'https://newassets.hcaptcha.com');
			assert.equal(parsed.log[0].sameSource, true);
			assert.equal(parsed.log[0].data.ready, true);
			assert.equal(parsed.log[0].data.hash, '#frame=checkbox&sitekey=abc');
			assert.deepEqual(parsed.portReply, {
				echo: 42,
				hash: '#frame=checkbox&sitekey=abc',
			});
		} finally {
			frame.dispose();
		}
	});

	test('WidgetPostMessageRelay delivers messages queued synchronously before port.start()', () => {
		const delivered = [];
		const relay = new WidgetPostMessageRelay({
			ownerId: 'queued-owner',
			sendEnvelope: (env) => delivered.push(env),
		});
		const listeners = [];
		const port = {
			postMessage() {},
			addEventListener(type, fn) {
				if (type === 'message') listeners.push(fn);
			},
			removeEventListener() {},
			start() {
				for (const fn of listeners) {
					fn({ data: { queued: 1 } });
				}
			},
			close() {},
		};
		try {
			relay.sendFramePostMessage({
				direction: 'parent-to-child',
				nodeId: 1,
				message: { cmd: 'init' },
				sourceOrigin: 'https://parent.example',
				targetOriginOrOptions: 'https://child.example',
				transfer: [port],
			});
			assert.equal(delivered.length, 2);
			assert.equal(delivered[0].kind, 'WIDGET_FRAME_POST_MESSAGE');
			assert.equal(delivered[1].kind, 'WIDGET_PORT_MESSAGE');
			assert.deepEqual(delivered[1].data, { queued: 1 });
		} finally {
			relay.dispose();
		}
	});

	test('WidgetPostMessageRelay detaches newly registered ports if sendEnvelope throws', () => {
		const boom = new Error('port closed');
		let throwCount = 0;
		const relay = new WidgetPostMessageRelay({
			ownerId: 'throw-owner',
			sendEnvelope: (env) => {
				if (env.kind === 'WIDGET_FRAME_POST_MESSAGE') {
					throwCount++;
					throw boom;
				}
				if (env.kind === 'WIDGET_PORT_MESSAGE') {
					throwCount++;
					throw boom;
				}
			},
		});
		let started = 0;
		let closed = 0;
		const listeners = [];
		const makePort = () => ({
			postMessage() {},
			addEventListener(type, fn) {
				if (type === 'message') listeners.push(fn);
			},
			removeEventListener(type, fn) {
				if (type === 'message') {
					const idx = listeners.indexOf(fn);
					if (idx >= 0) listeners.splice(idx, 1);
				}
			},
			start() {
				started++;
			},
			close() {
				closed++;
			},
		});
		try {
			const port = makePort();
			assert.throws(
				() =>
					relay.sendFramePostMessage({
						direction: 'parent-to-child',
						nodeId: 2,
						message: { cmd: 'init' },
						sourceOrigin: 'https://parent.example',
						targetOriginOrOptions: 'https://child.example',
						transfer: [port],
					}),
				(err) => err === boom,
			);
			assert.equal(throwCount, 1);
			assert.equal(listeners.length, 0);
			assert.equal(started, 0);
			assert.equal(closed, 0);
		} finally {
			relay.dispose();
		}
	});

	test('WidgetPostMessageRelay detaches nested ports on PORT_MESSAGE throw and cleans up inbound ports on postMessage throw', () => {
		let failNestedSend = false;
		const boom = new Error('nested send failed');
		const relay = new WidgetPostMessageRelay({
			ownerId: 'nested-throw-owner',
			sendEnvelope: (env) => {
				if (failNestedSend && env.kind === 'WIDGET_PORT_MESSAGE') {
					throw boom;
				}
			},
		});
		const outerListeners = [];
		const nestedListeners = [];
		let nestedStarted = 0;
		let nestedClosed = 0;
		const outerPort = {
			postMessage() {},
			addEventListener(type, fn) {
				if (type === 'message') outerListeners.push(fn);
			},
			removeEventListener(type, fn) {
				if (type === 'message') {
					const idx = outerListeners.indexOf(fn);
					if (idx >= 0) outerListeners.splice(idx, 1);
				}
			},
			start() {},
			close() {},
		};
		const nestedPort = {
			postMessage() {},
			addEventListener(type, fn) {
				if (type === 'message') nestedListeners.push(fn);
			},
			removeEventListener(type, fn) {
				if (type === 'message') {
					const idx = nestedListeners.indexOf(fn);
					if (idx >= 0) nestedListeners.splice(idx, 1);
				}
			},
			start() {
				nestedStarted++;
			},
			close() {
				nestedClosed++;
			},
		};
		try {
			relay.sendFramePostMessage({
				direction: 'parent-to-child',
				nodeId: 3,
				message: { cmd: 'init' },
				sourceOrigin: 'https://parent.example',
				targetOriginOrOptions: 'https://child.example',
				transfer: [outerPort],
			});
			failNestedSend = true;
			assert.throws(
				() => outerListeners[0]({ data: { hi: 1 }, ports: [nestedPort] }),
				(err) => err === boom,
			);
			assert.equal(nestedListeners.length, 0);
			assert.equal(nestedStarted, 0);
			assert.equal(nestedClosed, 0);

			// Inbound path: handlePortEnvelope cleans up materialized inbound ports
			// when rec.port.postMessage throws.
			outerPort.postMessage = () => {
				throw boom;
			};
			assert.throws(
				() =>
					relay.handlePortEnvelope({
						kind: 'WIDGET_PORT_MESSAGE',
						type: 'WIDGET_PORT_MESSAGE',
						direction: 'parent-to-child',
						nodeId: 3,
						portId: 'nested-throw-owner:p:1',
						data: { x: 1 },
						portIds: ['remote:p:99'],
					}),
				(err) => err === boom,
			);
			// The failed inbound port id must no longer be active in portsById.
			assert.equal(
				relay.handlePortEnvelope({
					kind: 'WIDGET_PORT_CLOSE',
					type: 'WIDGET_PORT_CLOSE',
					direction: 'parent-to-child',
					nodeId: 3,
					portId: 'remote:p:99',
				}),
				false,
			);
		} finally {
			relay.dispose();
		}
	});

	test('same-origin iframe contentWindow.eval and Function share objects without membrane errors (BotGuard pattern)', async () => {
		const { VdomWorkerRuntime, encodeWireFrame, WIRE_OP } =
			await import('../../dist/vdom.mjs');
		const rt = new VdomWorkerRuntime(() => {}, {});
		try {
			rt.handleMessage(
				encodeWireFrame(WIRE_OP.INIT, {
					tabId: 'bg-compat',
					url: 'https://accounts.google.com/v3/signin/identifier',
					origin: 'https://accounts.google.com',
				}),
			);
			rt.handleMessage(
				encodeWireFrame(WIRE_OP.LOAD_HTML, {
					url: 'https://accounts.google.com/v3/signin/identifier',
					html: `<!doctype html><html><body><script>
						var f = document.createElement('iframe');
						f.style.display = 'none';
						f.src = '/_/bscframe';
						document.body.appendChild(f);
						var cw = f.contentWindow;
						var fn = cw.eval('(function(state) { return typeof window + ":" + state.count + ":" + location.pathname; })');
						var fn2 = cw.Function('obj', 'return typeof self + ":" + obj.tag;');
						window.__res = {
							hrefOk: /^https:\\/\\/accounts\\.google\\.com\\/_\\/bscframe/.test(cw.location.href),
							evalOut: fn({ count: 7 }),
							fnOut: fn2({ tag: 'bg' }),
						};
					</script></body></html>`,
				}),
			);
			await new Promise((r) => setTimeout(r, 40));
			const res = JSON.parse(rt.realm.evaluate('JSON.stringify(window.__res)'));
			assert.equal(res.hrefOk, true);
			assert.equal(res.evalOut, 'object:7:/_/bscframe');
			assert.equal(res.fnOut, 'object:bg');
		} finally {
			rt.dispose();
		}
	});

	test('reCAPTCHA v2 bootstrap (api.js -> recaptcha__en.js -> api2/anchor + api2/bframe with window.name, referrer, ancestorOrigins, sibling MessageChannel)', async () => {
		const { createShadowFrame } = await import('../../dist/vdom.mjs');

		function makeMockHostDoc() {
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
					setProperty(k, v) {
						map.set(k, String(v));
					},
					removeProperty(k) {
						map.delete(k);
					},
					getPropertyValue(k) {
						return map.get(k) ?? '';
					},
				};
			}
			function makeNode(nodeType, tagName = '') {
				const attrs = new Map();
				const children = [];
				let textVal = '';
				const node = {
					nodeType,
					tagName: tagName ? tagName.toUpperCase() : '',
					localName: tagName ? tagName.toLowerCase() : '',
					parentNode: null,
					childNodes: children,
					style: makeStyle(),
					shadowRoot: null,
					get firstChild() {
						return children[0] ?? null;
					},
					get className() {
						return attrs.get('class') ?? '';
					},
					set className(v) {
						attrs.set('class', String(v));
					},
					get textContent() {
						return nodeType === 3
							? textVal
							: children.map((c) => c.textContent).join('');
					},
					set textContent(v) {
						if (nodeType === 3) textVal = String(v ?? '');
						else {
							children.length = 0;
							if (v) {
								const t = makeNode(3);
								t.textContent = String(v);
								node.appendChild(t);
							}
						}
					},
					get attributes() {
						return Array.from(attrs.entries()).map(([name, value]) => ({
							name,
							value,
						}));
					},
					setAttribute(k, v) {
						attrs.set(String(k).toLowerCase(), String(v));
					},
					getAttribute(k) {
						const key = String(k).toLowerCase();
						return attrs.has(key) ? attrs.get(key) : null;
					},
					removeAttribute(k) {
						attrs.delete(String(k).toLowerCase());
					},
					hasAttribute(k) {
						return attrs.has(String(k).toLowerCase());
					},
					appendChild(c) {
						if (c.parentNode) c.parentNode.removeChild(c);
						c.parentNode = node;
						children.push(c);
						return c;
					},
					insertBefore(c, ref) {
						if (c.parentNode) c.parentNode.removeChild(c);
						c.parentNode = node;
						const idx = ref ? children.indexOf(ref) : -1;
						if (idx === -1) children.push(c);
						else children.splice(idx, 0, c);
						return c;
					},
					removeChild(c) {
						const idx = children.indexOf(c);
						if (idx !== -1) {
							children.splice(idx, 1);
							c.parentNode = null;
						}
						return c;
					},
					addEventListener() {},
					removeEventListener() {},
					attachShadow() {
						const sr = makeNode(11, '#shadow-root');
						sr.mode = 'closed';
						sr.adoptedStyleSheets = [];
						node.shadowRoot = sr;
						return sr;
					},
				};
				return node;
			}
			const doc = {
				head: makeNode(1, 'head'),
				createElement(tag) {
					const el = makeNode(1, tag);
					el.ownerDocument = doc;
					return el;
				},
				createTextNode(t) {
					const n = makeNode(3);
					n.textContent = t;
					n.ownerDocument = doc;
					return n;
				},
				createComment(t) {
					const n = makeNode(8);
					n.textContent = t;
					n.ownerDocument = doc;
					return n;
				},
				addEventListener() {},
				removeEventListener() {},
			};
			return doc;
		}

		const hostDoc = makeMockHostDoc();
		const hostEl = hostDoc.createElement('div');
		const parentUrl = 'https://example.org/signup';
		const frame = createShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			url: parentUrl,
			fetchResource: async (url) => {
				if (url === 'https://www.google.com/recaptcha/api.js') {
					return `(function(){
						var w = window, cfg = w['___grecaptcha_cfg'] = w['___grecaptcha_cfg'] || {};
						var d = document, po = d.createElement('script');
						po.type = 'text/javascript';
						po.async = true;
						po.src = 'https://www.gstatic.com/recaptcha/releases/test/recaptcha__en.js';
						po.crossOrigin = 'anonymous';
						po.integrity = 'sha384-test';
						var e = d.querySelector('script[nonce]');
						var n = e && (e['nonce'] || e.getAttribute('nonce'));
						if (n) po.setAttribute('nonce', n);
						var s = d.getElementsByTagName('script')[0];
						s.parentNode.insertBefore(po, s);
					})();`;
				}
				if (
					url ===
					'https://www.gstatic.com/recaptcha/releases/test/recaptcha__en.js'
				) {
					return `(function(){
						var mount = document.querySelector('.g-recaptcha');
						if (!mount) return;
						var anchor = document.createElement('iframe');
						anchor.title = 'reCAPTCHA';
						anchor.name = 'a-xyz123';
						anchor.width = '304';
						anchor.height = '78';
						anchor.src = 'https://www.google.com/recaptcha/api2/anchor?k=' + mount.getAttribute('data-sitekey');
						mount.appendChild(anchor);
						window.addEventListener('message', function(ev) {
							if (ev.data === 'recaptcha-setup' && ev.ports && ev.ports[0]) {
								var port = ev.ports[0];
								port.onmessage = function(pe) {
									window.__recaptchaResult = pe.data;
									if (pe.data && pe.data.stage === 'anchor-ready') {
										var bframe = document.createElement('iframe');
										bframe.name = 'c-xyz123';
										bframe.src = 'https://www.google.com/recaptcha/api2/bframe?k=' + mount.getAttribute('data-sitekey');
										document.body.appendChild(bframe);
									}
								};
								port.postMessage({ ack: true });
							}
						});
					})();`;
				}
				return '';
			},
			fetchHtml: async (targetUrl) => {
				if (targetUrl.includes('/recaptcha/api2/anchor')) {
					return {
						url: targetUrl,
						html: `<!doctype html><html><body>
							<div id="recaptcha-anchor" role="checkbox" aria-checked="false">I'm not a robot</div>
							<script>
								var ch = new MessageChannel();
								ch.port1.onmessage = function(pe) {
									if (pe.data && pe.data.ack) {
										ch.port1.postMessage({
											stage: 'anchor-ready',
											name: window.name,
											referrer: document.referrer,
											ancestor0: location.ancestorOrigins[0],
											ancestorLen: location.ancestorOrigins.length,
											containsParent: location.ancestorOrigins.contains('https://example.org'),
										});
									}
								};
								window.parent.postMessage('recaptcha-setup', 'https://example.org', [ch.port2]);
								window.addEventListener('message', function(ev) {
									if (ev.data && ev.data.from === 'bframe' && ev.ports && ev.ports[0]) {
										var sp = ev.ports[0];
										sp.onmessage = function(spe) {
											sp.postMessage({ siblingPong: spe.data.ping + 1, anchorName: window.name });
										};
										ch.port1.postMessage({
											stage: 'sibling-linked',
											bframeName: ev.data.bframeName,
											anchorName: window.name,
											referrer: document.referrer,
											ancestor0: location.ancestorOrigins[0],
										});
									}
								});
							</script>
						</body></html>`,
					};
				}
				if (targetUrl.includes('/recaptcha/api2/bframe')) {
					return {
						url: targetUrl,
						html: `<!doctype html><html><body>
							<script>
								var anchorName = window.name.replace('c-', 'a-');
								var anchorWin = window.parent.frames[anchorName];
								var sch = new MessageChannel();
								sch.port1.onmessage = function(pe) {
									window.__siblingReply = pe.data;
								};
								anchorWin.postMessage({ from: 'bframe', bframeName: window.name }, 'https://www.google.com', [sch.port2]);
								sch.port1.postMessage({ ping: 99 });
							</script>
						</body></html>`,
					};
				}
				return {
					url: targetUrl,
					html: '<!doctype html><html><body></body></html>',
				};
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><head>
					<script src="https://www.google.com/recaptcha/api.js" async defer nonce="recap-nonce-1"></script>
				</head><body>
					<div class="g-recaptcha" data-sitekey="6Le-test-key"></div>
				</body></html>`,
				parentUrl,
			);

			const deadline = Date.now() + 2500;
			let parentState = null;
			while (Date.now() < deadline) {
				frame.viewport.flush();
				parentState = JSON.parse(
					await frame.eval('JSON.stringify(window.__recaptchaResult || null)'),
				);
				if (parentState && parentState.stage === 'sibling-linked') break;
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.deepEqual(parentState, {
				stage: 'sibling-linked',
				bframeName: 'c-xyz123',
				anchorName: 'a-xyz123',
				referrer: 'https://example.org/signup',
				ancestor0: 'https://example.org',
			});

			const bframeChild = Array.from(frame.childFrames.values()).find((c) =>
				c.src.includes('/recaptcha/api2/bframe'),
			);
			assert.ok(bframeChild, 'bframe child should be mounted');
			assert.equal(bframeChild.name, 'c-xyz123');
			const bframeReply = JSON.parse(
				bframeChild.runtime.realm.evaluate(
					'JSON.stringify(window.__siblingReply || null)',
				),
			);
			assert.deepEqual(bframeReply, {
				siblingPong: 100,
				anchorName: 'a-xyz123',
			});
		} finally {
			frame.dispose();
		}
	});

	test('PointerLock hostDoc mousemove/pointermove/mousedown/mouseup/wheel forwarding, zero-allocation coalescing, and WorkerDomBridge delivery', async () => {
		const { ViewportHost, VirtualDocument, installWorkerDomGlobals } =
			await import('../../dist/vdom.mjs');

		const docListeners = new Map();
		const shadowListeners = new Map();
		function makeStyle() {
			const map = new Map();
			return {
				setProperty(k, v) {
					map.set(k, String(v));
				},
				removeProperty(k) {
					map.delete(k);
				},
				getPropertyValue(k) {
					return map.get(k) ?? '';
				},
			};
		}
		function makeHostNode(nodeType, tagName = '') {
			const attrs = new Map();
			const children = [];
			const node = {
				nodeType,
				tagName: tagName ? tagName.toUpperCase() : '',
				localName: tagName ? tagName.toLowerCase() : '',
				parentNode: null,
				childNodes: children,
				style: makeStyle(),
				shadowRoot: null,
				get firstChild() {
					return children[0] ?? null;
				},
				get className() {
					return attrs.get('class') ?? '';
				},
				set className(v) {
					attrs.set('class', String(v));
				},
				setAttribute(k, v) {
					attrs.set(String(k).toLowerCase(), String(v));
				},
				getAttribute(k) {
					return attrs.get(String(k).toLowerCase()) ?? null;
				},
				removeAttribute(k) {
					attrs.delete(String(k).toLowerCase());
				},
				appendChild(c) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = node;
					children.push(c);
					return c;
				},
				insertBefore(c, ref) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = node;
					const idx = ref ? children.indexOf(ref) : -1;
					if (idx === -1) children.push(c);
					else children.splice(idx, 0, c);
					return c;
				},
				removeChild(c) {
					const idx = children.indexOf(c);
					if (idx !== -1) {
						children.splice(idx, 1);
						c.parentNode = null;
					}
					return c;
				},
				addEventListener(type, fn) {
					let set = shadowListeners.get(type);
					if (!set) {
						set = new Set();
						shadowListeners.set(type, set);
					}
					set.add(fn);
				},
				removeEventListener(type, fn) {
					shadowListeners.get(type)?.delete(fn);
				},
				attachShadow() {
					const sr = makeHostNode(11, '#shadow-root');
					sr.mode = 'closed';
					sr.adoptedStyleSheets = [];
					node.shadowRoot = sr;
					return sr;
				},
			};
			return node;
		}

		const hostDoc = {
			head: makeHostNode(1, 'head'),
			pointerLockElement: null,
			createElement(tag) {
				const el = makeHostNode(1, tag);
				el.ownerDocument = hostDoc;
				return el;
			},
			createTextNode() {
				return makeHostNode(3);
			},
			createComment() {
				return makeHostNode(8);
			},
			addEventListener(type, fn) {
				let set = docListeners.get(type);
				if (!set) {
					set = new Set();
					docListeners.set(type, set);
				}
				set.add(fn);
			},
			removeEventListener(type, fn) {
				docListeners.get(type)?.delete(fn);
			},
			dispatchDocEvent(type, ev) {
				for (const fn of Array.from(docListeners.get(type) ?? [])) {
					fn(ev);
				}
			},
		};
		const hostEl = hostDoc.createElement('div');
		const vdoc = new VirtualDocument('https://krunker.io/');
		const html = vdoc.createElement('html');
		const body = vdoc.createElement('body');
		const canvas = vdoc.createElement('canvas');
		body.appendChild(canvas);
		html.appendChild(body);
		vdoc.appendChild(html);

		const forwardedEvents = [];
		const scheduledFrames = [];
		const viewport = new ViewportHost(hostEl, {
			instanceId: 'krunk-pl-test',
			hostDocument: hostDoc,
			virtualDocument: vdoc,
			onEvent: (ev) => forwardedEvents.push(ev),
			scheduleFrame: (cb) => {
				scheduledFrames.push(cb);
				return scheduledFrames.length;
			},
			cancelFrame: () => {},
		});

		const winTarget = {};
		const bridge = installWorkerDomGlobals(winTarget, {
			doc: vdoc,
			url: 'https://krunker.io/',
			origin: 'https://krunker.io',
		});

		try {
			// Mount canvas node in ViewportHost
			viewport.enqueue([
				{ op: 1, nodeId: canvas.nodeId, tagName: 'canvas' },
				{ op: 4, parentId: 0, childId: canvas.nodeId },
			]);
			viewport.flush();

			// Simulate closed-ShadowRoot fallback: hostEl holds pointerLockElement
			viewport.handleMediaCommand({
				op: 'pointer_lock',
				nodeId: canvas.nodeId,
			});
			hostDoc.pointerLockElement = hostEl;
			hostDoc.dispatchDocEvent('pointerlockchange', {});

			// Deliver pointerlockchange to WorkerDomBridge
			assert.equal(forwardedEvents.length, 1);
			assert.equal(forwardedEvents[0].type, 'pointerlockchange');
			assert.equal(forwardedEvents[0].pointerLockNodeId, canvas.nodeId);
			bridge.handleForwardedEvent(forwardedEvents[0]);
			assert.equal(vdoc._pointerLockElement, canvas);
			forwardedEvents.length = 0;

			// High-frequency 1000Hz mousemove events on hostDoc (never entering closed shadow)
			hostDoc.dispatchDocEvent('mousemove', {
				clientX: 100,
				clientY: 200,
				movementX: 12,
				movementY: -4,
				buttons: 1,
			});
			const queuedObj = viewport.pendingMoveEvents.get('mousemove');
			assert.ok(queuedObj, 'first mousemove should be queued');

			hostDoc.dispatchDocEvent('mousemove', {
				clientX: 105,
				clientY: 198,
				movementX: 8,
				movementY: -6,
				buttons: 1,
			});
			// Verify zero-allocation in-place mutation (exact same object reference!)
			assert.strictEqual(
				viewport.pendingMoveEvents.get('mousemove'),
				queuedObj,
				'coalescing must mutate queued move entry in-place without allocating a new object',
			);
			assert.equal(queuedObj.movementX, 20);
			assert.equal(queuedObj.movementY, -10);
			assert.equal(queuedObj.clientX, 105);
			assert.equal(queuedObj.clientY, 198);
			assert.equal(queuedObj.nodeId, canvas.nodeId);

			// mousedown on hostDoc flushes pending moves first, then forwards mousedown
			hostDoc.dispatchDocEvent('mousedown', {
				clientX: 105,
				clientY: 198,
				button: 0,
				buttons: 1,
			});
			hostDoc.dispatchDocEvent('wheel', {
				clientX: 105,
				clientY: 198,
				deltaX: 0,
				deltaY: -120,
				deltaMode: 0,
			});

			assert.equal(forwardedEvents.length, 4);
			assert.equal(forwardedEvents[0].type, 'pointerrawupdate');
			assert.equal(forwardedEvents[0].movementX, 20);
			assert.equal(forwardedEvents[0].movementY, -10);
			assert.equal(forwardedEvents[1].type, 'mousemove');
			assert.equal(forwardedEvents[1].movementX, 20);
			assert.equal(forwardedEvents[1].movementY, -10);
			assert.equal(forwardedEvents[2].type, 'mousedown');
			assert.equal(forwardedEvents[2].button, 0);
			assert.equal(forwardedEvents[2].buttons, 1);
			assert.equal(forwardedEvents[3].type, 'wheel');
			assert.equal(forwardedEvents[3].deltaY, -120);

			// Verify WorkerDomBridge delivers to _pointerLockElement and bubbles to document & window
			const received = [];
			canvas.addEventListener('mousemove', (e) =>
				received.push(['canvas', e.type, e.movementX, e.movementY, e.buttons]),
			);
			vdoc.addEventListener('mousemove', (e) =>
				received.push(['doc', e.type, e.movementX, e.movementY, e.buttons]),
			);
			winTarget.addEventListener('mousemove', (e) =>
				received.push(['win', e.type, e.movementX, e.movementY, e.buttons]),
			);
			winTarget.addEventListener('mousedown', (e) =>
				received.push(['win', e.type, e.button, e.buttons]),
			);
			winTarget.addEventListener('wheel', (e) =>
				received.push(['win', e.type, e.deltaY]),
			);

			for (const ev of forwardedEvents) {
				bridge.handleForwardedEvent(ev);
			}
			assert.deepEqual(received, [
				['canvas', 'mousemove', 20, -10, 1],
				['doc', 'mousemove', 20, -10, 1],
				['win', 'mousemove', 20, -10, 1],
				['win', 'mousedown', 0, 1],
				['win', 'wheel', -120],
			]);

			// Verify WeakSet dedupe: shadow-originated event followed by hostDoc does not double-fire
			forwardedEvents.length = 0;
			const sharedEvent = {
				target: viewport.getNode(canvas.nodeId),
				clientX: 110,
				clientY: 205,
				button: 2,
				buttons: 2,
			};
			for (const fn of Array.from(shadowListeners.get('mousedown') ?? [])) {
				fn(sharedEvent);
			}
			hostDoc.dispatchDocEvent('mousedown', sharedEvent);
			assert.equal(
				forwardedEvents.filter((e) => e.type === 'mousedown').length,
				1,
				'shadow-originated event must not double-fire on hostDoc',
			);

			// Verify dispose cleans up hostDoc pointer listeners
			viewport.dispose();
			assert.equal(docListeners.get('mousemove')?.size ?? 0, 0);
			assert.equal(docListeners.get('pointermove')?.size ?? 0, 0);
			assert.equal(docListeners.get('mousedown')?.size ?? 0, 0);
			assert.equal(docListeners.get('mouseup')?.size ?? 0, 0);
			assert.equal(docListeners.get('wheel')?.size ?? 0, 0);
		} finally {
			bridge.dispose();
			viewport.dispose();
		}
	});

	test('Real Web Worker mode (inProcess: false) loads Google /sorry/index -> recaptcha/api.js -> api2/anchor child worker + nested webworker.js', async () => {
		const { Worker: NodeWorker } = await import('node:worker_threads');
		const { createShadowFrame, WorkerPool } = await import(
			pathToFileURL(resolve('dist/vdom.mjs')).href
		);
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
				if (type === 'message') listeners.delete(fn);
			};
			// Mirror browser DedicatedWorkerGlobalScope: native cross-origin Worker throws SecurityError.
			globalThis.Worker = class NativeCrossOriginWorker {
				constructor(url) {
					throw new DOMException(
						"Failed to construct 'Worker': cross-origin script blocked: " + String(url),
						'SecurityError',
					);
				}
			};
			parentPort.on('message', (data) => {
				const ev = { data, ports: [] };
				if (typeof globalThis.onmessage === 'function') globalThis.onmessage(ev);
				for (const fn of Array.from(listeners)) fn(ev);
			});
			(0, eval)(readFileSync(workerData.workerBundlePath, 'utf8'));
		`;

		const spawnedWorkers = [];
		class RealWorkerShim {
			constructor() {
				this._listeners = new Map();
				this._nw = new NodeWorker(workerBootstrap, {
					eval: true,
					workerData: { workerBundlePath },
				});
				spawnedWorkers.push(this._nw);
				this._nw.on('message', (data) => {
					const ev = { data, ports: [] };
					for (const fn of Array.from(this._listeners.get('message') ?? [])) {
						fn(ev);
					}
				});
				this._nw.on('error', (err) => {
					for (const fn of Array.from(this._listeners.get('error') ?? [])) {
						fn({ message: err.message, error: err });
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
				void this._nw.terminate();
			}
		}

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
					for (const part of String(val || '').split(';')) {
						const idx = part.indexOf(':');
						if (idx === -1) continue;
						const k = part.slice(0, idx).trim().toLowerCase();
						const v = part.slice(idx + 1).trim();
						if (k) map.set(k, v);
					}
				},
				setProperty(k, v) {
					map.set(String(k).toLowerCase(), String(v));
				},
				removeProperty(k) {
					map.delete(String(k).toLowerCase());
				},
				getPropertyValue(k) {
					return map.get(String(k).toLowerCase()) ?? '';
				},
			};
		}

		function makeHostNode(nodeType, tagName = '') {
			const attrs = new Map();
			const children = [];
			const node = {
				nodeType,
				tagName: tagName ? tagName.toUpperCase() : '',
				localName: tagName ? tagName.toLowerCase() : '',
				parentNode: null,
				childNodes: children,
				style: makeStyle(),
				shadowRoot: null,
				textContent: '',
				get firstChild() {
					return children[0] ?? null;
				},
				get id() {
					return attrs.get('id') ?? '';
				},
				set id(v) {
					attrs.set('id', String(v));
				},
				get className() {
					return attrs.get('class') ?? '';
				},
				set className(v) {
					attrs.set('class', String(v));
				},
				get attributes() {
					return Array.from(attrs.entries()).map(([name, value]) => ({
						name,
						value,
					}));
				},
				setAttribute(k, v) {
					attrs.set(String(k).toLowerCase(), String(v));
				},
				getAttribute(k) {
					return attrs.get(String(k).toLowerCase()) ?? null;
				},
				removeAttribute(k) {
					attrs.delete(String(k).toLowerCase());
				},
				appendChild(c) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = node;
					children.push(c);
					return c;
				},
				insertBefore(c, ref) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = node;
					const idx = ref ? children.indexOf(ref) : -1;
					if (idx === -1) children.push(c);
					else children.splice(idx, 0, c);
					return c;
				},
				removeChild(c) {
					const idx = children.indexOf(c);
					if (idx !== -1) {
						children.splice(idx, 1);
						c.parentNode = null;
					}
					return c;
				},
				addEventListener() {},
				removeEventListener() {},
				attachShadow() {
					const sr = makeHostNode(11, '#shadow-root');
					sr.mode = 'closed';
					sr.adoptedStyleSheets = [];
					node.shadowRoot = sr;
					return sr;
				},
				getBoundingClientRect() {
					return {
						left: 0,
						top: 0,
						width: 1280,
						height: 800,
						right: 1280,
						bottom: 800,
					};
				},
			};
			return node;
		}

		const hostDoc = {
			head: makeHostNode(1, 'head'),
			body: makeHostNode(1, 'body'),
			createElement(tag) {
				const el = makeHostNode(1, tag);
				el.ownerDocument = hostDoc;
				return el;
			},
			createTextNode(t) {
				const n = makeHostNode(3);
				n.textContent = String(t ?? '');
				return n;
			},
			createComment(t) {
				const n = makeHostNode(8);
				n.textContent = String(t ?? '');
				return n;
			},
			addEventListener() {},
			removeEventListener() {},
		};

		const fetchedUrls = [];
		const fetchHtml = async (url) => {
			fetchedUrls.push(`html:${url}`);
			if (url.includes('/sorry/index')) {
				return {
					url,
					html: `<!doctype html><html><head><title>Sorry</title></head><body>
						<form id="captcha-form" action="index" method="post">
							<script src="https://www.google.com/recaptcha/api.js" async defer></script>
							<div id="recaptcha" class="g-recaptcha" data-sitekey="6LfwuyUTAAAAAOAmoS0fdqijC2PbbdH4kjq62Y1b"></div>
						</form>
					</body></html>`,
				};
			}
			if (url.includes('/recaptcha/api2/anchor')) {
				return {
					url,
					html: `<!doctype html><html><head>
						<link rel="stylesheet" href="https://www.gstatic.com/recaptcha/releases/test/styles__ltr.css">
					</head><body>
						<div id="rc-anchor-container">
							<span id="recaptcha-anchor" role="checkbox" aria-checked="false" data-worker-ready="no"></span>
						</div>
						<script src="https://www.gstatic.com/recaptcha/releases/test/recaptcha__en.js"></script>
					</body></html>`,
				};
			}
			return { url, html: '<!doctype html><html><body></body></html>' };
		};

		const fetchResource = async (url) => {
			fetchedUrls.push(`res:${url}`);
			if (url.includes('/recaptcha/api.js')) {
				return `
					(function() {
						var host = document.getElementById('recaptcha');
						if (!host) return;
						var iframe = document.createElement('iframe');
						iframe.setAttribute('name', 'a-sorry123');
						iframe.setAttribute('width', '304');
						iframe.setAttribute('height', '78');
						iframe.setAttribute('src', 'https://www.google.com/recaptcha/api2/anchor?ar=1&k=6LfwuyUTAAAAAOAmoS0fdqijC2PbbdH4kjq62Y1b');
						host.appendChild(iframe);
					})();
				`;
			}
			if (url.includes('styles__ltr.css')) {
				return '#recaptcha-anchor { width: 28px; height: 28px; display: inline-block; }';
			}
			if (url.includes('recaptcha__en.js')) {
				return `
					(function() {
						var anchor = document.getElementById('recaptcha-anchor');
						if (!anchor) return;
						var w = new Worker('https://www.google.com/recaptcha/api2/webworker.js?hl=en&v=test');
						w.onmessage = function(ev) {
							anchor.setAttribute('data-worker-ready', String(ev.data));
						};
						w.postMessage('ping');
					})();
				`;
			}
			return '';
		};

		const fetchBinaryResource = async (url) => {
			fetchedUrls.push(`bin:${url}`);
			if (url.includes('/recaptcha/api2/webworker.js')) {
				const code = `self.onmessage = function(e) { self.postMessage('pong:' + e.data); };`;
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'application/javascript' },
					body: new TextEncoder().encode(code),
				};
			}
			return {
				status: 404,
				statusText: 'Not Found',
				url,
				headers: {},
				body: new Uint8Array(0),
			};
		};

		const prevWorker = globalThis.Worker;
		globalThis.Worker = RealWorkerShim;
		const pool = new WorkerPool({
			workerFactory: () => new RealWorkerShim(),
		});
		const container = hostDoc.createElement('div');
		const frameErrors = [];
		const frame = createShadowFrame(container, {
			inProcess: false,
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			pool,
			hostDocument: hostDoc,
			fetchHtml,
			fetchResource,
			fetchBinaryResource,
			onError: (err) => frameErrors.push(err),
		});

		function findById(node, id) {
			if (!node) return null;
			if (node.getAttribute && node.getAttribute('id') === id) return node;
			for (const ch of node.childNodes || []) {
				const found = findById(ch, id);
				if (found) return found;
			}
			if (node.shadowRoot) return findById(node.shadowRoot, id);
			return null;
		}

		try {
			await frame.navigate('https://www.google.com/sorry/index');

			// Poll until the real child worker renders #recaptcha-anchor AND completes
			// the nested cross-origin webworker.js round-trip.
			let anchorNode = null;
			const deadline = Date.now() + 10000;
			while (Date.now() < deadline) {
				for (const rec of frame.children?.values() ?? []) {
					const root = rec.viewport?.shadowRoot || rec.viewport?.host;
					const found = findById(root, 'recaptcha-anchor');
					if (
						found &&
						found.getAttribute('data-worker-ready') === 'pong:ping'
					) {
						anchorNode = found;
						break;
					}
				}
				if (anchorNode) break;
				await new Promise((r) => setTimeout(r, 40));
			}

			assert.equal(
				frameErrors.length,
				0,
				`Expected zero ShadowFrame errors, got: ${frameErrors.map((e) => e.message).join('; ')}`,
			);
			assert.ok(
				anchorNode,
				`Expected #recaptcha-anchor in real child worker with data-worker-ready="pong:ping"; fetched=${JSON.stringify(fetchedUrls)}`,
			);
			assert.equal(anchorNode.getAttribute('role'), 'checkbox');
			assert.equal(anchorNode.getAttribute('data-worker-ready'), 'pong:ping');
			assert.ok(
				fetchedUrls.some((u) => u.includes('/recaptcha/api2/anchor')),
				'child iframe HTML must be fetched',
			);
			assert.ok(
				fetchedUrls.some((u) => u.includes('/recaptcha/api2/webworker.js')),
				'nested webworker.js must be fetched through ScopedWorker',
			);
		} finally {
			frame.dispose();
			pool.dispose();
			for (const nw of spawnedWorkers) {
				await nw.terminate().catch(() => {});
			}
			if (prevWorker === undefined) {
				delete globalThis.Worker;
			} else {
				globalThis.Worker = prevWorker;
			}
		}
	});

	test('reCAPTCHA child iframes with scrolling="no" apply overflow: hidden on both wrapper and child rootEl, size 304x78, and sync dynamic style/scrolling mutations', async () => {
		const { createShadowFrame } = await import('../../dist/vdom.mjs');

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
					for (const part of String(val || '').split(';')) {
						const idx = part.indexOf(':');
						if (idx === -1) continue;
						const k = part.slice(0, idx).trim().toLowerCase();
						const v = part.slice(idx + 1).trim();
						if (k) map.set(k, v);
					}
				},
				setProperty(k, v) {
					map.set(String(k).toLowerCase(), String(v));
				},
				removeProperty(k) {
					map.delete(String(k).toLowerCase());
				},
				getPropertyValue(k) {
					return map.get(String(k).toLowerCase()) ?? '';
				},
			};
		}

		function makeNode(nodeType, tagName = '') {
			const attrs = new Map();
			const children = [];
			const node = {
				nodeType,
				tagName: tagName ? tagName.toUpperCase() : '',
				localName: tagName ? tagName.toLowerCase() : '',
				parentNode: null,
				childNodes: children,
				style: makeStyle(),
				shadowRoot: null,
				textContent: '',
				get firstChild() {
					return children[0] ?? null;
				},
				get attributes() {
					return Array.from(attrs.entries()).map(([name, value]) => ({
						name,
						value,
					}));
				},
				setAttribute(k, v) {
					const lower = String(k).toLowerCase();
					attrs.set(lower, String(v));
					if (lower === 'style') {
						node.style.cssText = String(v);
					}
				},
				getAttribute(k) {
					return attrs.get(String(k).toLowerCase()) ?? null;
				},
				removeAttribute(k) {
					const lower = String(k).toLowerCase();
					attrs.delete(lower);
					if (lower === 'style') {
						node.style.cssText = '';
					}
				},
				appendChild(c) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = node;
					children.push(c);
					return c;
				},
				insertBefore(c, ref) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = node;
					const idx = ref ? children.indexOf(ref) : -1;
					if (idx === -1) children.push(c);
					else children.splice(idx, 0, c);
					return c;
				},
				removeChild(c) {
					const idx = children.indexOf(c);
					if (idx !== -1) {
						children.splice(idx, 1);
						c.parentNode = null;
					}
					return c;
				},
				addEventListener() {},
				removeEventListener() {},
				attachShadow() {
					const sr = makeNode(11, '#shadow-root');
					sr.mode = 'closed';
					sr.adoptedStyleSheets = [];
					node.shadowRoot = sr;
					return sr;
				},
			};
			return node;
		}

		const hostDoc = {
			head: makeNode(1, 'head'),
			createElement(tag) {
				const el = makeNode(1, tag);
				el.ownerDocument = hostDoc;
				return el;
			},
			createTextNode(t) {
				const n = makeNode(3);
				n.textContent = String(t ?? '');
				return n;
			},
			createComment(t) {
				const n = makeNode(8);
				n.textContent = String(t ?? '');
				return n;
			},
			addEventListener() {},
			removeEventListener() {},
		};

		const hostEl = hostDoc.createElement('div');
		const frame = createShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://www.google.com/sorry/index',
			fetchHtml: async (url) => ({
				url,
				html: '<!doctype html><html><body><div>widget</div></body></html>',
			}),
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><body>
					<iframe id="anchor-frame" name="a-1" width="304" height="78" scrolling="no" frameborder="0" src="https://www.google.com/recaptcha/api2/anchor?k=test"></iframe>
					<iframe id="bframe-frame" name="c-1" scrolling="no" frameborder="0" style="width: 100%; height: 100%;" src="https://www.google.com/recaptcha/api2/bframe?k=test"></iframe>
					<iframe id="dyn-frame" name="d-1" width="300" height="200" src="https://www.google.com/recaptcha/api2/bframe?k=dyn"></iframe>
				</body></html>`,
				'https://www.google.com/sorry/index',
			);

			await new Promise((r) => setTimeout(r, 120));
			frame.viewport.flush();

			const children = Array.from(frame.childFrames.values());
			const anchorRec = children.find((c) => c.name === 'a-1');
			const bframeRec = children.find((c) => c.name === 'c-1');
			const dynRec = children.find((c) => c.name === 'd-1');
			assert.ok(anchorRec, 'anchor child viewport should be mounted');
			assert.ok(bframeRec, 'bframe child viewport should be mounted');
			assert.ok(dynRec, 'dyn child viewport should be mounted');

			const anchorContainer = frame.viewport.getNode(anchorRec.nodeId);
			const anchorRoot = anchorContainer.shadowRoot.firstChild.firstChild;
			assert.equal(anchorContainer.style.getPropertyValue('width'), '304px');
			assert.equal(anchorContainer.style.getPropertyValue('height'), '78px');
			assert.equal(anchorContainer.style.getPropertyValue('border'), '0');
			assert.equal(
				anchorContainer.style.getPropertyValue('overflow'),
				'hidden',
			);
			assert.equal(anchorRoot.style.getPropertyValue('overflow'), 'hidden');
			assert.equal(anchorRoot.style.getPropertyValue('margin'), '0');
			assert.equal(anchorRoot.style.getPropertyValue('padding'), '0');
			assert.equal(anchorRoot.style.getPropertyValue('border'), '0');
			assert.equal(
				anchorRoot.style.getPropertyValue('box-sizing'),
				'border-box',
			);

			const bframeContainer = frame.viewport.getNode(bframeRec.nodeId);
			const bframeRoot = bframeContainer.shadowRoot.firstChild.firstChild;
			assert.equal(
				bframeContainer.style.getPropertyValue('overflow'),
				'hidden',
			);
			assert.equal(bframeRoot.style.getPropertyValue('overflow'), 'hidden');

			const dynContainer = frame.viewport.getNode(dynRec.nodeId);
			const dynRoot = dynContainer.shadowRoot.firstChild.firstChild;
			assert.equal(dynRoot.style.getPropertyValue('overflow'), 'auto');

			// Dynamically mutate scrolling="no", then remove it, then collapse via height: 0px & visibility: hidden
			await frame.eval(
				`document.getElementById('dyn-frame').setAttribute('scrolling', 'no');`,
			);
			frame.viewport.flush();
			assert.equal(dynRoot.style.getPropertyValue('overflow'), 'hidden');

			await frame.eval(
				`document.getElementById('dyn-frame').removeAttribute('scrolling');`,
			);
			frame.viewport.flush();
			assert.equal(dynRoot.style.getPropertyValue('overflow'), 'auto');

			await frame.eval(
				`document.getElementById('dyn-frame').setAttribute('style', 'width: 300px; height: 0px;');`,
			);
			frame.viewport.flush();
			assert.equal(dynRoot.style.getPropertyValue('overflow'), 'hidden');

			await frame.eval(
				`document.getElementById('dyn-frame').setAttribute('style', 'width: 300px; height: 200px; visibility: hidden;');`,
			);
			frame.viewport.flush();
			assert.equal(dynRoot.style.getPropertyValue('overflow'), 'hidden');

			await frame.eval(
				`document.getElementById('dyn-frame').setAttribute('style', 'width: 300px; height: 200px; visibility: visible;');`,
			);
			frame.viewport.flush();
			assert.equal(dynRoot.style.getPropertyValue('overflow'), 'auto');
		} finally {
			frame.dispose();
		}
	});

	test('programmatic form.submit() on /sorry/index with g-recaptcha-response emits POST WIRE_OP.NAVIGATE with urlencoded body and redirects to search results', async () => {
		const { createShadowFrame } = await import('../../dist/vdom.mjs');

		function makeStyle() {
			const map = new Map();
			return {
				setProperty(k, v) {
					map.set(String(k).toLowerCase(), String(v));
				},
				removeProperty(k) {
					map.delete(String(k).toLowerCase());
				},
				getPropertyValue(k) {
					return map.get(String(k).toLowerCase()) ?? '';
				},
			};
		}
		function makeNode(nodeType, tagName = '') {
			const attrs = new Map();
			const children = [];
			const node = {
				nodeType,
				tagName: tagName ? tagName.toUpperCase() : '',
				localName: tagName ? tagName.toLowerCase() : '',
				parentNode: null,
				childNodes: children,
				style: makeStyle(),
				shadowRoot: null,
				textContent: '',
				get firstChild() {
					return children[0] ?? null;
				},
				setAttribute(k, v) {
					attrs.set(String(k).toLowerCase(), String(v));
				},
				getAttribute(k) {
					return attrs.get(String(k).toLowerCase()) ?? null;
				},
				removeAttribute(k) {
					attrs.delete(String(k).toLowerCase());
				},
				appendChild(c) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = node;
					children.push(c);
					return c;
				},
				insertBefore(c, ref) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = node;
					const idx = ref ? children.indexOf(ref) : -1;
					if (idx === -1) children.push(c);
					else children.splice(idx, 0, c);
					return c;
				},
				removeChild(c) {
					const idx = children.indexOf(c);
					if (idx !== -1) {
						children.splice(idx, 1);
						c.parentNode = null;
					}
					return c;
				},
				addEventListener() {},
				removeEventListener() {},
				attachShadow() {
					const sr = makeNode(11, '#shadow-root');
					sr.mode = 'closed';
					sr.adoptedStyleSheets = [];
					node.shadowRoot = sr;
					return sr;
				},
			};
			return node;
		}
		const hostDoc = {
			head: makeNode(1, 'head'),
			createElement(tag) {
				const el = makeNode(1, tag);
				el.ownerDocument = hostDoc;
				return el;
			},
			createTextNode(t) {
				const n = makeNode(3);
				n.textContent = String(t ?? '');
				return n;
			},
			createComment(t) {
				const n = makeNode(8);
				n.textContent = String(t ?? '');
				return n;
			},
			addEventListener() {},
			removeEventListener() {},
		};

		const fetchCalls = [];
		const frame = createShadowFrame(hostDoc.createElement('div'), {
			inProcess: true,
			hostDocument: hostDoc,
			fetchHtml: async (url, init) => {
				fetchCalls.push({
					url,
					method: init?.method ?? 'GET',
					body: init?.body ?? null,
					headers: init?.headers ?? null,
				});
				if (init?.method === 'POST' && url.includes('/sorry/index')) {
					return {
						url: 'https://www.google.com/search?q=weather',
						html: '<!doctype html><html><head><title>weather - Google Search</title></head><body><div id="search">Weather Results</div></body></html>',
						cookies: 'GOOGLE_ABUSE_EXEMPTION=ID=test123',
					};
				}
				return {
					url,
					html: `<!doctype html><html><body>
						<form id="captcha-form" action="index" method="post">
							<script>
								var submitCallback = function(response) {
									document.getElementById('captcha-form').submit();
								};
							</script>
							<div id="recaptcha" class="g-recaptcha" data-callback="submitCallback">
								<textarea id="g-recaptcha-response" name="g-recaptcha-response"></textarea>
							</div>
							<input type="hidden" name="q" value="EgQ_sorry_token">
							<input type="hidden" name="continue" value="https://www.google.com/search?q=weather">
						</form>
					</body></html>`,
				};
			},
		});

		try {
			await frame.navigate(
				'https://www.google.com/sorry/index?continue=https://www.google.com/search?q=weather&q=EgQ_sorry_token',
			);
			await new Promise((r) => setTimeout(r, 80));

			// Simulate recaptcha__en.js populating g-recaptcha-response and invoking data-callback="submitCallback"
			await frame
				.eval(
					`(() => {
				var ta = document.getElementById('g-recaptcha-response');
				ta.value = '03AFcWeA_solved_token_123';
				window.submitCallback('03AFcWeA_solved_token_123');
			})()`,
				)
				.catch((err) => {
					if (!String(err?.message || '').includes('ShadowFrame navigated')) {
						throw err;
					}
				});

			const deadline = Date.now() + 2000;
			while (
				frame.url !== 'https://www.google.com/search?q=weather' &&
				Date.now() < deadline
			) {
				await new Promise((r) => setTimeout(r, 30));
			}

			const postCall = fetchCalls.find((c) => c.method === 'POST');
			assert.ok(postCall, 'form.submit() must trigger a POST fetchHtml call');
			assert.equal(postCall.url, 'https://www.google.com/sorry/index');
			assert.equal(
				postCall.headers?.['content-type'],
				'application/x-www-form-urlencoded',
			);
			const params = new URLSearchParams(postCall.body);
			assert.equal(
				params.get('g-recaptcha-response'),
				'03AFcWeA_solved_token_123',
			);
			assert.equal(params.get('q'), 'EgQ_sorry_token');
			assert.equal(
				params.get('continue'),
				'https://www.google.com/search?q=weather',
			);
			assert.equal(frame.url, 'https://www.google.com/search?q=weather');
			assert.equal(frame.title, 'weather - Google Search');
		} finally {
			frame.dispose();
		}
	});

	test('reCAPTCHA styles__ltr.css: IE6/IE7 * html hacks are neutralized, body { margin: 0 } and spinner @keyframes scope cleanly, and child 304x78 viewport keeps overflow: hidden with zero host-CSS leakage', async () => {
		const {
			buildHostResetCSS,
			remapRootSelector,
			scopeCSS,
			ViewportHost,
			MUTATION_OP,
		} = await import('../../dist/vdom.mjs');

		// 1. IE6/IE7 star-html hacks in Closure / reCAPTCHA styles__ltr.css MUST
		// NOT match <div class="vdom-html"> inside <div class="stomp-root">.
		assert.equal(
			remapRootSelector('* html .goog-inline-block'),
			'* :not(*) .goog-inline-block',
		);
		assert.equal(
			remapRootSelector(':first-child+html .goog-inline-block'),
			':first-child+:not(*) .goog-inline-block',
		);
		assert.equal(
			remapRootSelector('*:first-child+html .foo, body'),
			'*:first-child+:not(*) .foo, div:where(.vdom-body)',
		);
		assert.equal(remapRootSelector('* :root .bar'), '* :not(*) .bar');
		assert.equal(
			remapRootSelector('html, body'),
			'div:where(.vdom-html), div:where(.vdom-body)',
		);

		// 2. Real reCAPTCHA anchor + spinner CSS rules scope cleanly, including
		// cubic-bezier(...) commas inside animation shorthand.
		const recaptchaCss = `
			.goog-inline-block{position:relative;display:-moz-inline-box;display:inline-block}
			* html .goog-inline-block{display:inline}
			:first-child+html .goog-inline-block{display:inline}
			body{margin:0}
			.rc-anchor-normal{height:74px;width:300px}
			.recaptcha-checkbox-spinner{position:absolute;top:-4px;left:-4px;width:36px;height:36px;animation:spinner-spin 2.5s cubic-bezier(0.4, 0, 0.2, 1) infinite}
			@keyframes spinner-spin{0%{transform:rotate(0deg)}100%{transform:rotate(360deg)}}
		`;
		const scoped = scopeCSS(recaptchaCss, {
			instanceId: 'rc-anchor-1',
			namespaceCustomProps: true,
			scopeViewportUnits: true,
		});
		assert.ok(scoped.css.includes('div:where(.vdom-body) { margin: 0; }'));
		assert.ok(
			scoped.css.includes('* :not(*) .goog-inline-block { display: inline; }'),
		);
		assert.ok(
			!scoped.css.includes('* .vdom-html .goog-inline-block'),
			'must never emit * .vdom-html which breaks .goog-inline-block layout',
		);
		assert.ok(
			scoped.css.includes(
				'animation: vdom-rc-anchor-1-spinner-spin 2.5s cubic-bezier(0.4, 0, 0.2, 1) infinite;',
			),
		);
		assert.ok(scoped.css.includes('@keyframes vdom-rc-anchor-1-spinner-spin'));

		// 3. Host reset CSS isolates :host and [data-stomp-child-viewport] from
		// parent typography/color/alignment leakage.
		const resetCss = buildHostResetCSS();
		assert.ok(resetCss.includes(':host { all: initial;'));
		assert.ok(resetCss.includes('[data-stomp-child-viewport] {'));
		assert.ok(resetCss.includes('font: initial;'));
		assert.ok(resetCss.includes('line-height: initial;'));

		// 4. Child 304x78 scrolling="no" ViewportHost preserves width/height/box-sizing
		// and keeps rootEl overflow: hidden even after html/body mutations flush.
		const makeStyle = () => {
			const map = new Map();
			return {
				get cssText() {
					return Array.from(map.entries())
						.map(([k, v]) => `${k}: ${v}`)
						.join('; ');
				},
				set cssText(val) {
					map.clear();
					for (const part of String(val || '').split(';')) {
						const idx = part.indexOf(':');
						if (idx === -1) continue;
						const k = part.slice(0, idx).trim().toLowerCase();
						const v = part.slice(idx + 1).trim();
						if (k) map.set(k, v);
					}
				},
				setProperty(k, v) {
					map.set(String(k).toLowerCase(), String(v));
				},
				removeProperty(k) {
					map.delete(String(k).toLowerCase());
				},
				getPropertyValue(k) {
					return map.get(String(k).toLowerCase()) ?? '';
				},
			};
		};
		const makeNode = (nodeType, tagName = '') => {
			const attrs = new Map();
			const style = makeStyle();
			let text = '';
			const node = {
				nodeType,
				tagName: tagName ? tagName.toUpperCase() : '',
				localName: tagName ? tagName.toLowerCase() : '',
				parentNode: null,
				childNodes: [],
				style,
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
				get attributes() {
					return Array.from(attrs.entries()).map(([name, value]) => ({
						name,
						value,
					}));
				},
				get textContent() {
					return nodeType === 3
						? text
						: this.childNodes.map((c) => c.textContent).join('');
				},
				set textContent(v) {
					text = String(v ?? '');
				},
				setAttribute(k, v) {
					const lk = String(k).toLowerCase();
					attrs.set(lk, String(v));
					if (lk === 'style') style.cssText = String(v);
				},
				getAttribute(k) {
					const lk = String(k).toLowerCase();
					return attrs.has(lk) ? attrs.get(lk) : null;
				},
				removeAttribute(k) {
					attrs.delete(String(k).toLowerCase());
				},
				appendChild(c) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = this;
					this.childNodes.push(c);
					return c;
				},
				insertBefore(c, ref) {
					if (!ref) return this.appendChild(c);
					if (c.parentNode) c.parentNode.removeChild(c);
					const idx = this.childNodes.indexOf(ref);
					c.parentNode = this;
					if (idx === -1) this.childNodes.push(c);
					else this.childNodes.splice(idx, 0, c);
					return c;
				},
				removeChild(c) {
					const idx = this.childNodes.indexOf(c);
					if (idx !== -1) {
						this.childNodes.splice(idx, 1);
						c.parentNode = null;
					}
					return c;
				},
				addEventListener() {},
				removeEventListener() {},
				attachShadow({ mode }) {
					const sr = makeNode(11);
					sr.mode = mode;
					sr.host = this;
					sr.adoptedStyleSheets = [];
					this.shadowRoot = sr;
					return sr;
				},
			};
			return node;
		};
		const mockDoc = {
			head: makeNode(1, 'head'),
			createElement(tag) {
				const el = makeNode(1, tag);
				el.ownerDocument = mockDoc;
				return el;
			},
			createTextNode(t) {
				const n = makeNode(3);
				n.textContent = t;
				n.ownerDocument = mockDoc;
				return n;
			},
			createDocumentFragment() {
				const f = makeNode(11);
				f.ownerDocument = mockDoc;
				return f;
			},
			addEventListener() {},
			removeEventListener() {},
		};
		const parentHostEl = mockDoc.createElement('div');
		const parentVp = new ViewportHost(parentHostEl, {
			instanceId: 'rc-parent',
			hostDocument: mockDoc,
		});
		try {
			parentVp.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'iframe' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 3, name: 'width', value: '304' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 3, name: 'height', value: '78' },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 3,
					name: 'frameborder',
					value: '0',
				},
				{ op: MUTATION_OP.SET_ATTR, nodeId: 3, name: 'scrolling', value: 'no' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 },
			]);
			parentVp.flush();
			const childVp = parentVp.mountChildViewport(3, {
				instanceId: 'rc-child',
			});
			assert.ok(childVp);
			const container = parentVp.getNode(3);
			assert.equal(container.style.getPropertyValue('width'), '304px');
			assert.equal(container.style.getPropertyValue('height'), '78px');
			assert.equal(container.style.getPropertyValue('border'), '0');
			assert.equal(container.style.getPropertyValue('overflow'), 'hidden');
			assert.equal(
				container.style.getPropertyValue('box-sizing'),
				'border-box',
			);

			// Mount html + body inside child viewport and flush; rootEl MUST stay overflow: hidden!
			childVp.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
			]);
			childVp.flush();
			const childRootEl = childVp.getNode(0);
			assert.equal(childRootEl.style.getPropertyValue('overflow'), 'hidden');
			assert.equal(childRootEl.style.getPropertyValue('overflow-x'), '');
			assert.equal(childRootEl.style.getPropertyValue('overflow-y'), '');
		} finally {
			parentVp.dispose();
		}
	});

	test('reCAPTCHA bframe popup positioning stays inside visible viewport with host chrome offset, tall html, bframe resize, and scroll', async () => {
		const { createShadowFrame } = await import('../../dist/vdom.mjs');

		// Simulate PowerMouse chrome offsets: 240px sidebar + 84px top toolbar,
		// visible viewport 1040x636, tall scrollable page (2200px).
		const HOST_ORIGIN_X = 240;
		const HOST_ORIGIN_Y = 84;
		const VIEWPORT_W = 1040;
		const VIEWPORT_H = 636;
		const DOC_HEIGHT = 2200;
		// Anchor lives at document coordinates (120, 460) with size 304x78.
		const ANCHOR_DOC_X = 120;
		const ANCHOR_DOC_Y = 460;
		const ANCHOR_W = 304;
		const ANCHOR_H = 78;

		let currentScrollTop = 0;
		const currentScrollLeft = 0;
		const listenersByRoot = new WeakMap();

		const makeStyle = () => {
			const map = new Map();
			return {
				get cssText() {
					return Array.from(map.entries())
						.map(([k, v]) => `${k}: ${v}`)
						.join('; ');
				},
				set cssText(val) {
					map.clear();
					for (const part of String(val || '').split(';')) {
						const idx = part.indexOf(':');
						if (idx === -1) continue;
						const k = part.slice(0, idx).trim().toLowerCase();
						const v = part.slice(idx + 1).trim();
						if (k) map.set(k, v);
					}
				},
				setProperty(k, v) {
					map.set(String(k).toLowerCase(), String(v));
				},
				removeProperty(k) {
					map.delete(String(k).toLowerCase());
				},
				getPropertyValue(k) {
					return map.get(String(k).toLowerCase()) ?? '';
				},
			};
		};

		const parsePx = (v) => {
			const m = /^(-?\d+(?:\.\d+)?)px$/i.exec(String(v || '').trim());
			return m ? Number(m[1]) : null;
		};

		const makeNode = (nodeType, tagName = '') => {
			const attrs = new Map();
			const style = makeStyle();
			let text = '';
			const node = {
				nodeType,
				tagName: tagName ? tagName.toUpperCase() : '',
				localName: tagName ? tagName.toLowerCase() : '',
				className: '',
				parentNode: null,
				childNodes: [],
				style,
				shadowRoot: null,
				ownerDocument: null,
				scrollTop: 0,
				scrollLeft: 0,
				get attributes() {
					return Array.from(attrs.entries()).map(([name, value]) => ({
						name,
						value,
					}));
				},
				get textContent() {
					if (nodeType === 3) return text;
					return this.childNodes.map((c) => c.textContent).join('');
				},
				set textContent(v) {
					text = String(v ?? '');
				},
				setAttribute(k, v) {
					const lk = String(k).toLowerCase();
					attrs.set(lk, String(v));
					if (lk === 'style') style.cssText = String(v);
					if (lk === 'class') node.className = String(v);
				},
				getAttribute(k) {
					const lk = String(k).toLowerCase();
					return attrs.has(lk) ? attrs.get(lk) : null;
				},
				removeAttribute(k) {
					attrs.delete(String(k).toLowerCase());
				},
				appendChild(c) {
					if (c.parentNode) c.parentNode.removeChild(c);
					c.parentNode = this;
					this.childNodes.push(c);
					return c;
				},
				insertBefore(c, ref) {
					if (!ref) return this.appendChild(c);
					if (c.parentNode) c.parentNode.removeChild(c);
					const idx = this.childNodes.indexOf(ref);
					c.parentNode = this;
					if (idx === -1) this.childNodes.push(c);
					else this.childNodes.splice(idx, 0, c);
					return c;
				},
				removeChild(c) {
					const idx = this.childNodes.indexOf(c);
					if (idx !== -1) {
						this.childNodes.splice(idx, 1);
						c.parentNode = null;
					}
					return c;
				},
				get clientWidth() {
					if (node.className === 'stomp-root') return VIEWPORT_W;
					if (node.className === 'vdom-html') return VIEWPORT_W;
					return parsePx(style.getPropertyValue('width')) ?? 0;
				},
				get clientHeight() {
					if (node.className === 'stomp-root') return VIEWPORT_H;
					if (node.className === 'vdom-html') return DOC_HEIGHT;
					return parsePx(style.getPropertyValue('height')) ?? 0;
				},
				get scrollWidth() {
					return VIEWPORT_W;
				},
				get scrollHeight() {
					if (
						node.className === 'stomp-root' ||
						node.className === 'vdom-html'
					) {
						return DOC_HEIGHT;
					}
					return this.clientHeight;
				},
				getBoundingClientRect() {
					// Host root viewport sits at (HOST_ORIGIN_X, HOST_ORIGIN_Y)
					if (node.className === 'stomp-root') {
						return {
							x: HOST_ORIGIN_X,
							y: HOST_ORIGIN_Y,
							left: HOST_ORIGIN_X,
							top: HOST_ORIGIN_Y,
							right: HOST_ORIGIN_X + VIEWPORT_W,
							bottom: HOST_ORIGIN_Y + VIEWPORT_H,
							width: VIEWPORT_W,
							height: VIEWPORT_H,
						};
					}
					if (node.className === 'vdom-html') {
						const y = HOST_ORIGIN_Y - currentScrollTop;
						const x = HOST_ORIGIN_X - currentScrollLeft;
						return {
							x,
							y,
							left: x,
							top: y,
							right: x + VIEWPORT_W,
							bottom: y + DOC_HEIGHT,
							width: VIEWPORT_W,
							height: DOC_HEIGHT,
						};
					}
					if (
						attrs.get('id') === 'recaptcha' ||
						attrs.get('title') === 'reCAPTCHA'
					) {
						// Inert <template> before mountChildViewport has 0x0; once mounted as <div> it has 304x78.
						const isTemplate = node.localName === 'template';
						const w = isTemplate ? 0 : ANCHOR_W;
						const h = isTemplate ? 0 : ANCHOR_H;
						const x = HOST_ORIGIN_X + ANCHOR_DOC_X - currentScrollLeft;
						const y = HOST_ORIGIN_Y + ANCHOR_DOC_Y - currentScrollTop;
						return {
							x,
							y,
							left: x,
							top: y,
							right: x + w,
							bottom: y + h,
							width: w,
							height: h,
						};
					}
					// Positioned bframe overlay wrapper div
					if (attrs.get('id') === 'bframe-overlay') {
						const docLeft = parsePx(style.getPropertyValue('left')) ?? 0;
						const docTop = parsePx(style.getPropertyValue('top')) ?? 0;
						const w = parsePx(style.getPropertyValue('width')) ?? 400;
						const h = parsePx(style.getPropertyValue('height')) ?? 580;
						const x = HOST_ORIGIN_X + docLeft - currentScrollLeft;
						const y = HOST_ORIGIN_Y + docTop - currentScrollTop;
						return {
							x,
							y,
							left: x,
							top: y,
							right: x + w,
							bottom: y + h,
							width: w,
							height: h,
						};
					}
					return {
						x: HOST_ORIGIN_X,
						y: HOST_ORIGIN_Y,
						left: HOST_ORIGIN_X,
						top: HOST_ORIGIN_Y,
						right: HOST_ORIGIN_X,
						bottom: HOST_ORIGIN_Y,
						width: 0,
						height: 0,
					};
				},
				attachShadow() {
					const listeners = new Map();
					const sr = {
						mode: 'closed',
						adoptedStyleSheets: [],
						childNodes: [],
						get firstChild() {
							return this.childNodes[0] ?? null;
						},
						appendChild(c) {
							c.parentNode = sr;
							sr.childNodes.push(c);
							return c;
						},
						removeChild(c) {
							const idx = sr.childNodes.indexOf(c);
							if (idx !== -1) sr.childNodes.splice(idx, 1);
							c.parentNode = null;
							return c;
						},
						addEventListener(type, fn) {
							if (!listeners.has(type)) listeners.set(type, []);
							listeners.get(type).push(fn);
						},
						removeEventListener(type, fn) {
							const list = listeners.get(type);
							if (!list) return;
							const idx = list.indexOf(fn);
							if (idx !== -1) list.splice(idx, 1);
						},
					};
					listenersByRoot.set(sr, listeners);
					node.shadowRoot = sr;
					return sr;
				},
			};
			return node;
		};

		const hostDoc = {
			head: makeNode(1, 'head'),
			createElement(tag) {
				const el = makeNode(1, tag);
				el.ownerDocument = hostDoc;
				return el;
			},
			createTextNode(t) {
				const n = makeNode(3);
				n.textContent = t;
				n.ownerDocument = hostDoc;
				return n;
			},
			createDocumentFragment() {
				const f = makeNode(11);
				f.ownerDocument = hostDoc;
				return f;
			},
			addEventListener() {},
			removeEventListener() {},
		};

		const container = hostDoc.createElement('div');
		const frame = createShadowFrame(container, {
			tabId: 'recaptcha-pos-test',
			url: 'https://www.google.com/sorry/index',
			hostDocument: hostDoc,
			inProcess: true,
		});

		try {
			frame.viewport.setViewportSize(VIEWPORT_W, VIEWPORT_H, 1);
			frame.loadHTML(
				`<!doctype html>
				<html>
					<body>
						<div id="recaptcha">
							<iframe id="anchor-frame" title="reCAPTCHA" width="304" height="78" frameborder="0" scrolling="no" src="https://www.google.com/recaptcha/api2/anchor?k=test"></iframe>
						</div>
					</body>
				</html>`,
				'https://www.google.com/sorry/index',
			);
			frame.viewport.flush();

			// Mount the anchor child viewport (replaces inert <template> with 304x78 <div>)
			const anchorNodeId = await frame.eval(
				`document.getElementById('anchor-frame').nodeId`,
			);
			const anchorVp = frame.viewport.mountChildViewport(anchorNodeId, {
				instanceId: 'rc-anchor-child',
			});
			assert.ok(anchorVp);

			// 1. Verify viewport dimensions are NOT clobbered by tall 2200px <html>,
			//    and anchor rect is viewport-relative (NOT shifted by 240x84 host chrome).
			const initialState = JSON.parse(
				await frame.eval(`(() => {
					const anchor = document.getElementById('anchor-frame');
					const r = anchor.getBoundingClientRect();
					return JSON.stringify({
						innerWidth: window.innerWidth,
						innerHeight: window.innerHeight,
						docClientW: document.documentElement.clientWidth,
						docClientH: document.documentElement.clientHeight,
						scrollY: window.scrollY,
						pageYOffset: window.pageYOffset,
						docScrollTop: document.documentElement.scrollTop,
						scrollingElIsHtml: document.scrollingElement === document.documentElement,
						anchorRect: { x: r.x, y: r.y, top: r.top, left: r.left, width: r.width, height: r.height },
					});
				})()`),
			);

			assert.equal(initialState.innerWidth, VIEWPORT_W);
			assert.equal(initialState.innerHeight, VIEWPORT_H);
			assert.equal(initialState.docClientW, VIEWPORT_W);
			assert.equal(initialState.docClientH, VIEWPORT_H);
			assert.equal(initialState.scrollY, 0);
			assert.equal(initialState.pageYOffset, 0);
			assert.equal(initialState.docScrollTop, 0);
			assert.equal(initialState.scrollingElIsHtml, true);
			assert.deepEqual(initialState.anchorRect, {
				x: ANCHOR_DOC_X,
				y: ANCHOR_DOC_Y,
				top: ANCHOR_DOC_Y,
				left: ANCHOR_DOC_X,
				width: ANCHOR_W,
				height: ANCHOR_H,
			});

			// 2. Simulate recaptcha__en.js positioning the bframe overlay wrapper div
			//    at initial 400x580, then resizing to 400x600 and audio 320x250.
			const positionScript = (bframeW, bframeH) => `(() => {
				let overlay = document.getElementById('bframe-overlay');
				if (!overlay) {
					overlay = document.createElement('div');
					overlay.id = 'bframe-overlay';
					overlay.style.position = 'absolute';
					overlay.style.zIndex = '2000000000';
					document.body.appendChild(overlay);
				}
				const anchor = document.getElementById('anchor-frame');
				const ar = anchor.getBoundingClientRect();
				const vw = window.innerWidth || document.documentElement.clientWidth;
				const vh = window.innerHeight || document.documentElement.clientHeight;
				const sy = window.pageYOffset || document.scrollingElement.scrollTop || 0;
				const sx = window.pageXOffset || document.scrollingElement.scrollLeft || 0;
				const pad = 10;
				const idealTop = ar.top + sy + ar.height / 2 - ${bframeH} / 2;
				const minTop = sy + pad;
				const maxTop = Math.max(minTop, sy + vh - ${bframeH} - pad);
				const top = Math.round(Math.max(minTop, Math.min(maxTop, idealTop)));
				const idealLeft = ar.left + sx;
				const minLeft = sx + pad;
				const maxLeft = Math.max(minLeft, sx + vw - ${bframeW} - pad);
				const left = Math.round(Math.max(minLeft, Math.min(maxLeft, idealLeft)));
				overlay.style.width = '${bframeW}px';
				overlay.style.height = '${bframeH}px';
				overlay.style.top = top + 'px';
				overlay.style.left = left + 'px';
				const sameTickRect = overlay.getBoundingClientRect();
				return JSON.stringify({
					top,
					left,
					sy,
					vw,
					vh,
					anchorTop: ar.top,
					sameTickViewportTop: sameTickRect.top,
				});
			})()`;

			const pos580 = JSON.parse(await frame.eval(positionScript(400, 580)));
			frame.viewport.flush();
			assert.ok(pos580.top >= 10, `top=${pos580.top} must not be negative`);
			assert.ok(
				pos580.top + 580 <= VIEWPORT_H - 10,
				`bottom=${pos580.top + 580} must stay inside viewport`,
			);
			assert.ok(pos580.left >= 10 && pos580.left + 400 <= VIEWPORT_W - 10);

			// Resize bframe from 400x580 -> 400x600
			const pos600 = JSON.parse(await frame.eval(positionScript(400, 600)));
			frame.viewport.flush();
			assert.ok(pos600.top >= 10 && pos600.top + 600 <= VIEWPORT_H - 10);

			// Switch to audio challenge (320x250)
			const posAudio = JSON.parse(await frame.eval(positionScript(320, 250)));
			frame.viewport.flush();
			assert.ok(posAudio.top >= 10 && posAudio.top + 250 <= VIEWPORT_H - 10);

			// 3. Scroll rootEl down by 350px and dispatch host scroll event on rootEl.
			const rootEl = frame.viewport.getNode(0);
			currentScrollTop = 350;
			rootEl.scrollTop = 350;
			const srListeners = listenersByRoot.get(container.shadowRoot);
			for (const fn of srListeners.get('scroll') ?? []) {
				fn({ target: rootEl, bubbles: false, cancelable: false });
			}

			// Verify scrollY, pageYOffset, documentElement.scrollTop, scrollingElement.scrollTop
			// all agree and anchorRect.top shifted cleanly by -350.
			const scrolledState = JSON.parse(
				await frame.eval(`(() => {
					const anchor = document.getElementById('anchor-frame');
					const r = anchor.getBoundingClientRect();
					return JSON.stringify({
						scrollY: window.scrollY,
						pageYOffset: window.pageYOffset,
						docScrollTop: document.documentElement.scrollTop,
						scrollingElScrollTop: document.scrollingElement.scrollTop,
						anchorTop: r.top,
					});
				})()`),
			);
			assert.equal(scrolledState.scrollY, 350);
			assert.equal(scrolledState.pageYOffset, 350);
			assert.equal(scrolledState.docScrollTop, 350);
			assert.equal(scrolledState.scrollingElScrollTop, 350);
			assert.equal(scrolledState.anchorTop, ANCHOR_DOC_Y - 350);
			assert.equal(
				scrolledState.anchorTop + scrolledState.scrollY,
				ANCHOR_DOC_Y,
			);

			// 4. Re-position bframe (400x580) after scrolling 350px:
			//    must stay inside [350 + 10, 350 + 636 - 580 - 10] and same-tick
			//    getBoundingClientRect().top must be viewport-relative (top - 350)!
			const posScrolled = JSON.parse(
				await frame.eval(positionScript(400, 580)),
			);
			frame.viewport.flush();
			assert.ok(
				posScrolled.top >= 350 + 10,
				`scrolled top=${posScrolled.top} must stay >= scrollY + 10`,
			);
			assert.ok(
				posScrolled.top + 580 <= 350 + VIEWPORT_H - 10,
				`scrolled bottom=${posScrolled.top + 580} must stay <= scrollY + vh - 10`,
			);
			assert.equal(posScrolled.sameTickViewportTop, posScrolled.top - 350);
			assert.ok(
				posScrolled.sameTickViewportTop >= 10 &&
					posScrolled.sameTickViewportTop + 580 <= VIEWPORT_H - 10,
			);

			// Verify measureNodeLayout also returns viewport-relative coords (not host chrome coords).
			const measuredAnchor = frame.viewport.measureNodeLayout(anchorNodeId);
			assert.ok(measuredAnchor);
			assert.equal(measuredAnchor.x, ANCHOR_DOC_X);
			assert.equal(measuredAnchor.y, ANCHOR_DOC_Y - 350);
			assert.equal(measuredAnchor.width, ANCHOR_W);
			assert.equal(measuredAnchor.height, ANCHOR_H);
		} finally {
			frame.dispose();
		}
	});
});
