import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createShadowFrame } from '../../dist/vdom.mjs';

function flushMicrotasks(turns = 12) {
	let p = Promise.resolve();
	for (let i = 0; i < turns; i++) {
		p = p.then(() => undefined);
	}
	return p;
}

function createFakeHostDocument() {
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

	function makeNode(nodeType, tagName = '') {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const node = {
			nodeType,
			tagName: tagName.toUpperCase(),
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			get isConnected() {
				let cur = node;
				while (cur) {
					if (cur === doc.body || cur === doc) return true;
					cur = cur.parentNode || cur.host || null;
				}
				return false;
			},
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				return this.childNodes.map((c) => c.textContent).join('');
			},
			set textContent(v) {
				const str = String(v ?? '');
				if (nodeType === 3 || nodeType === 8) {
					textVal = str;
				} else {
					this.childNodes.length = 0;
					if (str) {
						const t = makeNode(3);
						t.textContent = str;
						this.appendChild(t);
					}
				}
			},
			setAttribute(k, v) {
				attrs.set(String(k), String(v));
			},
			getAttribute(k) {
				return attrs.has(String(k)) ? attrs.get(String(k)) : null;
			},
			removeAttribute(k) {
				attrs.delete(String(k));
			},
			appendChild(child) {
				if (child && child.nodeType === 11 && Array.isArray(child.childNodes)) {
					const items = child.childNodes.splice(0, child.childNodes.length);
					for (const item of items) this.appendChild(item);
					return child;
				}
				if (child.parentNode) {
					const idx = child.parentNode.childNodes.indexOf(child);
					if (idx !== -1) child.parentNode.childNodes.splice(idx, 1);
				}
				child.parentNode = this;
				this.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return this.appendChild(child);
				if (child && child.nodeType === 11 && Array.isArray(child.childNodes)) {
					const items = child.childNodes.splice(0, child.childNodes.length);
					for (const item of items) this.insertBefore(item, ref);
					return child;
				}
				if (child.parentNode) {
					const prevIdx = child.parentNode.childNodes.indexOf(child);
					if (prevIdx !== -1) child.parentNode.childNodes.splice(prevIdx, 1);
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
			attachShadow() {
				const sr = makeNode(11, '#shadow-root');
				sr.host = this;
				return sr;
			},
			addEventListener(type, fn) {
				let set = listeners.get(type);
				if (!set) {
					set = new Set();
					listeners.set(type, set);
				}
				set.add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
			dispatchEvent(ev) {
				const set = listeners.get(ev.type);
				if (set) {
					for (const fn of set) fn(ev);
				}
				return true;
			},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					left: 0,
					top: 0,
					right: 1280,
					bottom: 720,
					width: 1280,
					height: 720,
				};
			},
		};
		return node;
	}

	const doc = {
		nodeType: 9,
		body: makeNode(1, 'body'),
		createElement(tag) {
			return makeNode(1, tag);
		},
		createElementNS(_ns, tag) {
			return makeNode(1, tag);
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			return n;
		},
		createComment(text) {
			const n = makeNode(8);
			n.textContent = text;
			return n;
		},
		createDocumentFragment() {
			return makeNode(11, '#document-fragment');
		},
		addEventListener() {},
		removeEventListener() {},
	};
	return doc;
}

function isDiscordHost(url) {
	try {
		const host = new URL(url).hostname;
		return host === 'discord.com' || host.endsWith('.discord.com');
	} catch {
		return false;
	}
}

describe('Worker-mode Discord token login & partitioned localStorage persistence', () => {
	it('persists Discord token across delete window.localStorage, supports localStorage.token property access, and gates non-Discord hosts', async () => {
		const hostDoc = createFakeHostDocument();
		const container = hostDoc.createElement('div');
		hostDoc.body.appendChild(container);

		const hostStore = new Map();
		const pages = new Map([
			[
				'https://discord.com/login',
				`<!doctype html><html><body><script>
					window.__capturedStore = window.localStorage;
					delete window.localStorage;
					window.__deletedGlobal = typeof window.localStorage === 'undefined';
				</script><div id="login">Login</div></body></html>`,
			],
			[
				'https://discord.com/channels/@me',
				`<!doctype html><html><body><script>
					const s = window.localStorage;
					delete window.localStorage;
					window.__bootTokenGetItem = s.getItem('token');
					window.__bootTokenProp = s.token;
					s.lastSeen = 'home';
				</script><div id="app">App</div></body></html>`,
			],
			[
				'https://evil-discord.com/login',
				`<!doctype html><html><body><script>
					window.__evilToken = window.localStorage.getItem('token');
				</script></body></html>`,
			],
		]);

		const shadow = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			edgeBundle: { enabled: false },
			fetchHtml: async (targetUrl) => ({
				html:
					pages.get(targetUrl) ?? '<!doctype html><html><body></body></html>',
				url: targetUrl,
			}),
			getInitialLocalStorage: (origin) => {
				const bucket = hostStore.get(origin);
				return bucket ? Object.fromEntries(bucket.entries()) : undefined;
			},
			onLocalStorageChange: (origin, key, value) => {
				let bucket = hostStore.get(origin);
				if (key === null) {
					hostStore.delete(origin);
					return;
				}
				if (value === null) {
					bucket?.delete(key);
					return;
				}
				if (!bucket) {
					bucket = new Map();
					hostStore.set(origin, bucket);
				}
				bucket.set(key, value);
			},
		});

		const tab = {
			shadow,
			url: '',
			tokenPort: null,
			tokenOrigin: '',
		};

		function syncShadowTokenPort() {
			const current = tab.url;
			let origin = '';
			if (current && isDiscordHost(current)) {
				origin = new URL(current).origin;
			}
			if (!origin) {
				tab.tokenPort?.close?.();
				tab.tokenPort = null;
				tab.tokenOrigin = '';
				return;
			}
			if (tab.tokenPort && tab.tokenOrigin === origin) return;
			tab.tokenPort?.close?.();
			const channel = new MessageChannel();
			const targetOrigin = origin;
			channel.port1.onmessage = (ev) => {
				const tok = ev.data && ev.data.token;
				if (typeof tok !== 'string') return;
				if (!isDiscordHost(tab.url)) return;
				if (new URL(tab.url).origin !== targetOrigin) return;
				tab.shadow.writeOriginLocalStorage(
					'token',
					JSON.stringify(tok),
					targetOrigin,
				);
				tab.url = `${targetOrigin}/channels/@me`;
				void tab.shadow.navigate(tab.url);
			};
			channel.port1.start?.();
			tab.tokenPort = channel.port2;
			tab.tokenOrigin = targetOrigin;
		}

		try {
			// 1. Non-Discord lookalike host never receives a tokenPort.
			tab.url = 'https://evil-discord.com/login';
			await shadow.navigate(tab.url);
			await flushMicrotasks();
			syncShadowTokenPort();
			assert.equal(
				tab.tokenPort,
				null,
				'non-Discord host must have null tokenPort',
			);

			// 2. Navigating to discord.com/login attaches a working tokenPort even after Discord deletes window.localStorage.
			tab.url = 'https://discord.com/login';
			await shadow.navigate(tab.url);
			await flushMicrotasks();
			syncShadowTokenPort();
			assert.ok(tab.tokenPort, 'discord.com/login must receive a tokenPort');
			assert.equal(await shadow.eval('window.__deletedGlobal'), true);

			// 3. Posting a token over tokenPort writes JSON-encoded token and navigates to /channels/@me with token intact.
			tab.tokenPort.start?.();
			tab.tokenPort.postMessage({ token: 'mfa.test_token_123' });
			await new Promise((r) => setTimeout(r, 30));
			await flushMicrotasks();

			assert.equal(tab.shadow.url, 'https://discord.com/channels/@me');
			assert.equal(
				await shadow.eval('window.__bootTokenGetItem'),
				'"mfa.test_token_123"',
				'reloaded /channels/@me must read JSON-encoded token via getItem before deleting window.localStorage',
			);
			assert.equal(
				await shadow.eval('window.__bootTokenProp'),
				'"mfa.test_token_123"',
				'reloaded /channels/@me must also read JSON-encoded token via Storage named property getter (s.token)',
			);
			assert.equal(
				hostStore.get('https://discord.com')?.get('lastSeen'),
				'home',
				'guest named property setter (s.lastSeen = ...) must sync back to host origin partition',
			);

			// 4. Navigating away from Discord revokes tokenPort and isolates Discord's localStorage from other origins.
			tab.url = 'https://evil-discord.com/login';
			await shadow.navigate(tab.url);
			await flushMicrotasks();
			syncShadowTokenPort();
			assert.equal(tab.tokenPort, null, 'leaving Discord must clear tokenPort');
			assert.equal(
				await shadow.eval('window.__evilToken'),
				null,
				'Discord token must never leak to another origin localStorage',
			);
		} finally {
			tab.tokenPort?.close?.();
			shadow.dispose();
		}
	});
});
