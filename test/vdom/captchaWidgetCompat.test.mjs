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
		assert.equal(hcDst.style.getPropertyValue('display'), 'block');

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

		await new Promise((r) => setTimeout(r, 30));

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

		await new Promise((r) => setTimeout(r, 30));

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

			await new Promise((r) => setTimeout(r, 120));
			frame.viewport.flush();

			const raw = await frame.eval(
				'JSON.stringify({ log: window.__log, portReply: window.__portReply })',
			);
			const parsed = JSON.parse(raw);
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
});
