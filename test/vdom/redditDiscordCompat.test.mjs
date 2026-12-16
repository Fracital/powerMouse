import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let vdomMod;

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

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-reddit-discord-test-'));
	const vdomOut = join(tempDir, 'vdom.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/vdom/index.ts')],
		outfile: vdomOut,
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
	});
	vdomMod = await import(pathToFileURL(vdomOut).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

describe('Reddit & Discord ShadowFrame + Controller compatibility', () => {
	test('Discord POST /api/v9/auth/login preserves headers, JSON body, and 400 JSON response', async () => {
		const { createShadowFrame } = vdomMod;
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const captured = [];

		const sf = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://discord.com/login',
			initialCookies: '__dcfduid=abc123; __sdcfduid=def456',
			fetchBinaryResource: async (url, init) => {
				captured.push({ url, init });
				const payload = JSON.stringify({
					captcha_key: ['captcha-required'],
					captcha_service: 'hcaptcha',
					captcha_sitekey: 'a9b5fb07-92ff-493f-86fe-352a2803b3df',
				});
				return {
					status: 400,
					statusText: 'Bad Request',
					url,
					headers: { 'content-type': 'application/json' },
					body: new TextEncoder().encode(payload),
				};
			},
		});

		try {
			sf.loadHTML(
				'<!doctype html><html><head><title>Discord</title></head><body><div id="app-mount"></div></body></html>',
				'https://discord.com/login',
			);
			await new Promise((r) => setTimeout(r, 50));

			await sf.eval(`void (async () => {
				const res = await fetch('https://discord.com/api/v9/auth/login', {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-Super-Properties': 'eyJvcyI6IkxpbnV4In0=',
						'X-Discord-Locale': 'en-US',
					},
					body: JSON.stringify({
						login: 'user@example.com',
						password: 'password123',
						undelete: false,
					}),
				});
				window.__loginStatus = res.status;
				window.__loginBody = await res.text();
			})(); undefined;`);

			await new Promise((r) => setTimeout(r, 80));

			assert.equal(captured.length, 1);
			assert.equal(captured[0].url, 'https://discord.com/api/v9/auth/login');
			assert.equal(captured[0].init.method, 'POST');
			assert.equal(
				captured[0].init.headers['content-type'] ??
					captured[0].init.headers['Content-Type'],
				'application/json',
			);
			assert.equal(
				captured[0].init.headers['x-super-properties'] ??
					captured[0].init.headers['X-Super-Properties'],
				'eyJvcyI6IkxpbnV4In0=',
			);
			assert.equal(
				captured[0].init.headers['x-discord-locale'] ??
					captured[0].init.headers['X-Discord-Locale'],
				'en-US',
			);
			const parsedReqBody = JSON.parse(captured[0].init.body);
			assert.equal(parsedReqBody.login, 'user@example.com');
			assert.equal(parsedReqBody.undelete, false);

			const status = await sf.eval('window.__loginStatus');
			const respText = await sf.eval('window.__loginBody');
			assert.equal(status, 400);
			const parsedResp = JSON.parse(respText);
			assert.deepEqual(parsedResp.captcha_key, ['captcha-required']);
			assert.equal(parsedResp.captcha_service, 'hcaptcha');
		} finally {
			sf.dispose();
		}
	});

	test('Discord Gateway WebSocket bridges text, sliced binary frames, and custom 4004 close code', async () => {
		const { createShadowFrame } = vdomMod;
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const wsLog = [];
		let serverOnMessage = null;
		let serverOnClose = null;

		const sf = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://discord.com/login',
			connectWebSocket: (
				url,
				protocols,
				requestHeaders,
				onopen,
				onmessage,
				onclose,
			) => {
				wsLog.push({ url, protocols, requestHeaders });
				serverOnMessage = onmessage;
				serverOnClose = onclose;
				queueMicrotask(() => onopen('', ''));
				return [
					(data) => {
						wsLog.push({ sent: data });
					},
					(code, reason) => {
						wsLog.push({ closedByClient: { code, reason } });
					},
				];
			},
		});

		try {
			sf.loadHTML(
				'<!doctype html><html><head></head><body></body></html>',
				'https://discord.com/login',
			);
			await new Promise((r) => setTimeout(r, 50));

			await sf.eval(`(() => {
				window.__wsEvents = [];
				const ws = new WebSocket('wss://gateway.discord.gg/?encoding=json&v=9&compress=zlib-stream');
				ws.binaryType = 'arraybuffer';
				ws.onopen = () => {
					window.__wsEvents.push('open');
					ws.send(JSON.stringify({ op: 2, d: { token: 'test' } }));
				};
				ws.onmessage = (ev) => {
					if (typeof ev.data === 'string') {
						window.__wsEvents.push('text:' + ev.data);
					} else {
						const bytes = Array.from(new Uint8Array(ev.data));
						window.__wsEvents.push('bin:' + bytes.join(','));
					}
				};
				ws.onclose = (ev) => {
					window.__wsEvents.push('close:' + ev.code + ':' + ev.reason + ':' + ev.wasClean);
				};
			})()`);

			await new Promise((r) => setTimeout(r, 60));

			assert.ok(wsLog.length >= 1);
			assert.equal(
				wsLog[0].url,
				'wss://gateway.discord.gg/?encoding=json&v=9&compress=zlib-stream',
			);
			assert.ok(
				wsLog[0].requestHeaders.some(
					([k, v]) =>
						k.toLowerCase() === 'origin' && v === 'https://discord.com',
				),
				'WebSocket handshake should carry Origin: https://discord.com',
			);

			// Send a text Hello frame and a sliced Uint8Array (non-zero byteOffset)
			serverOnMessage(
				JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }),
			);
			const backing = new Uint8Array([
				0xaa, 0xbb, 0x78, 0x9c, 0x00, 0x00, 0xff, 0xff, 0xcc,
			]);
			const slice = backing.subarray(2, 8);
			serverOnMessage(slice);
			serverOnClose(4004, 'Authentication failed.');

			await new Promise((r) => setTimeout(r, 60));

			const events = JSON.parse(
				await sf.eval('JSON.stringify(window.__wsEvents)'),
			);
			assert.equal(events[0], 'open');
			assert.equal(
				events[1],
				'text:{"op":10,"d":{"heartbeat_interval":41250}}',
			);
			assert.equal(events[2], 'bin:120,156,0,0,255,255');
			assert.equal(events[3], 'close:4004:Authentication failed.:true');

			const sentMsg = wsLog.find((entry) => 'sent' in entry);
			assert.ok(sentMsg);
			assert.deepEqual(JSON.parse(sentMsg.sent), {
				op: 2,
				d: { token: 'test' },
			});
		} finally {
			sf.dispose();
		}
	});

	test('ShadowFrame normalizes POSIX "C" locale in hostEnv to BCP-47 en-US', async () => {
		const { createShadowFrame } = vdomMod;
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');

		const sf = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://www.reddit.com/login/',
			hostEnv: {
				language: 'C',
				languages: ['C', 'POSIX'],
			},
		});

		try {
			sf.loadHTML(
				'<!doctype html><html><head></head><body></body></html>',
				'https://www.reddit.com/login/',
			);
			await new Promise((r) => setTimeout(r, 50));
			const lang = await sf.eval('navigator.language');
			assert.notEqual(lang, 'C');
			assert.notEqual(lang, 'POSIX');
		} finally {
			sf.dispose();
		}
	});

	test('Reddit redirect navigation updates ShadowFrame URL, history, and cookies', async () => {
		const { createShadowFrame } = vdomMod;
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const urlChanges = [];

		const sf = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			onUrlChange: (u) => urlChanges.push(u),
			fetchHtml: async (url) => {
				if (url === 'https://www.reddit.com/login/') {
					return {
						html: '<!doctype html><html><head><title>Welcome to Reddit</title></head><body><main>Login</main></body></html>',
						url: 'https://www.reddit.com/login/?rdt=12345',
						cookies: 'csrf_token=tok123; csv=2',
					};
				}
				return { html: '<html><body></body></html>', url };
			},
		});

		try {
			await sf.navigate('https://www.reddit.com/login/');
			await new Promise((r) => setTimeout(r, 50));
			assert.equal(sf.url, 'https://www.reddit.com/login/?rdt=12345');
			assert.ok(urlChanges.includes('https://www.reddit.com/login/?rdt=12345'));
			const cookie = await sf.eval('document.cookie');
			assert.ok(cookie.includes('csrf_token=tok123'));
		} finally {
			sf.dispose();
		}
	});
});
