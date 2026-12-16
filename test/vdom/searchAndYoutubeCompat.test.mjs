import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { StompRealm } from '../../dist/realm.mjs';
import {
	bindWorkerDomToRealm,
	createShadowFrame,
	ScopedStyleEngine,
	VirtualDocument,
} from '../../dist/vdom.mjs';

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
			namespaceURI,
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			scrollTop: 0,
			scrollLeft: 0,
			ownerDocument: null,
			get firstChild() {
				return node.childNodes[0] ?? null;
			},
			get lastChild() {
				return node.childNodes[node.childNodes.length - 1] ?? null;
			},
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				if (node.childNodes.length === 0) return textVal;
				return node.childNodes.map((c) => c.textContent ?? '').join('');
			},
			set textContent(v) {
				textVal = String(v ?? '');
				node.childNodes = [];
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v ?? ''));
			},
			setAttribute(name, value) {
				attrs.set(name, String(value));
			},
			getAttribute(name) {
				return attrs.has(name) ? attrs.get(name) : null;
			},
			removeAttribute(name) {
				attrs.delete(name);
			},
			appendChild(child) {
				if (child.nodeType === 11 && !child._isShadowRoot) {
					const moved = child.childNodes.slice();
					for (const item of moved) node.appendChild(item);
					return child;
				}
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = node;
				node.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				if (child.nodeType === 11 && !child._isShadowRoot) {
					const moved = child.childNodes.slice();
					for (const item of moved) node.insertBefore(item, ref);
					return child;
				}
				if (child.parentNode) child.parentNode.removeChild(child);
				const idx = node.childNodes.indexOf(ref);
				child.parentNode = node;
				if (idx === -1) node.childNodes.push(child);
				else node.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = node.childNodes.indexOf(child);
				if (idx !== -1) node.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			replaceChild(next, old) {
				const idx = node.childNodes.indexOf(old);
				if (idx !== -1) {
					if (next.parentNode) next.parentNode.removeChild(next);
					next.parentNode = node;
					old.parentNode = null;
					node.childNodes[idx] = next;
				}
				return old;
			},
			attachShadow({ mode }) {
				const sr = makeNode(11, '#shadow-root');
				sr._isShadowRoot = true;
				sr.mode = mode;
				sr.host = node;
				sr.ownerDocument = doc;
				node._closedShadow = sr;
				if (mode === 'open') node.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				if (!listeners.has(key)) listeners.set(key, []);
				listeners.get(key).push(fn);
			},
			removeEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				const arr = listeners.get(key);
				if (!arr) return;
				const idx = arr.indexOf(fn);
				if (idx !== -1) arr.splice(idx, 1);
			},
			_listeners: listeners,
		};
		return node;
	}

	const createdTags = [];
	const doc = {
		createdTags,
		createElement(tag) {
			createdTags.push(String(tag).toLowerCase());
			const node = makeNode(1, tag, 'http://www.w3.org/1999/xhtml');
			node.ownerDocument = doc;
			return node;
		},
		createElementNS(ns, tag) {
			createdTags.push(String(tag).toLowerCase());
			const node = makeNode(1, tag, ns);
			node.ownerDocument = doc;
			return node;
		},
		createDocumentFragment() {
			const node = makeNode(11, '#document-fragment');
			node.ownerDocument = doc;
			return node;
		},
		createTextNode(text) {
			const node = makeNode(3);
			node.textContent = text;
			node.ownerDocument = doc;
			return node;
		},
		createComment(text) {
			const node = makeNode(8);
			node.textContent = text;
			node.ownerDocument = doc;
			return node;
		},
	};
	return doc;
}

describe('VDOM Search Engines & YouTube Polymer/ShadyDOM Compatibility', () => {
	test('1. Google-style GET search <form> with hidden inputs, Enter key, and form.requestSubmit(submitBtn)', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const navigated = [];

		const frame = createShadowFrame(container, {
			tabId: 'google-search',
			url: 'https://www.google.com/',
			hostDocument: hostDoc,
			inProcess: true,
			onNavigate: (url, info) => {
				navigated.push({ url, method: info?.method ?? 'GET' });
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html>
				<html>
					<body>
						<form id="tsf" action="/search" method="GET">
							<input type="hidden" name="hl" value="en">
							<input type="hidden" name="sca_esv" value="abc123">
							<input id="q" type="text" name="q" value="powermouse">
							<button id="go" type="submit" name="source" value="hp">Google Search</button>
							<button id="lucky" type="submit" name="btnI" value="1">I am Feeling Lucky</button>
						</form>
					</body>
				</html>`,
				'https://www.google.com/',
			);

			await frame.eval(`(() => {
				const form = document.getElementById('tsf');
				const input = document.getElementById('q');
				const lucky = document.getElementById('lucky');

				// 1. Enter key on search input picks first submitter (#go).
				input.dispatchEvent(new KeyboardEvent('keydown', {
					key: 'Enter',
					code: 'Enter',
					bubbles: true,
					cancelable: true,
				}));

				// 2. Explicit requestSubmit(submitBtn) serializes that submitter (#lucky).
				input.value = 'stomp proxy';
				form.requestSubmit(lucky);
			})()`);

			assert.equal(navigated.length, 2);
			assert.equal(navigated[0].method, 'GET');
			assert.equal(
				navigated[0].url,
				'https://www.google.com/search?hl=en&sca_esv=abc123&q=powermouse&source=hp',
			);
			assert.equal(navigated[1].method, 'GET');
			assert.equal(
				navigated[1].url,
				'https://www.google.com/search?hl=en&sca_esv=abc123&q=stomp+proxy&btnI=1',
			);
		} finally {
			frame.dispose();
		}
	});

	test('2. POST <form> with form="..." external association and disabled <fieldset> exclusion', () => {
		const url = 'https://forms.example/entry';
		const doc = new VirtualDocument({ url });
		const styleEngine = new ScopedStyleEngine('post-form-test');
		const realm = new StompRealm({
			id: 'post-form-test',
			url,
			origin: 'https://forms.example',
			isolationMode: 'vm',
		});
		const navigated = [];

		const bridge = bindWorkerDomToRealm(realm, {
			doc,
			styleEngine,
			url,
			origin: 'https://forms.example',
			onNavigate: (targetUrl, info) => {
				navigated.push({ url: targetUrl, ...info });
			},
		});

		try {
			doc.parseHTML(`<!doctype html>
				<html>
					<body>
						<form id="post-form" action="/submit" method="POST" enctype="application/x-www-form-urlencoded">
							<input type="hidden" name="csrf" value="tok99">
							<fieldset disabled>
								<legend>
									<input type="text" name="legend_keep" value="in-legend">
								</legend>
								<input type="text" name="disabled_input" value="must-skip">
								<select name="disabled_select">
									<option value="skip" selected>Skip</option>
								</select>
							</fieldset>
						</form>
						<input id="ext-q" form="post-form" type="text" name="ext_field" value="attached">
						<button id="ext-submit" form="post-form" type="submit" name="action" value="save">Save</button>
					</body>
				</html>`);

			realm.evaluate(`(() => {
				const btn = document.getElementById('ext-submit');
				btn.click();
			})()`);

			assert.equal(navigated.length, 1);
			assert.equal(navigated[0].url, 'https://forms.example/submit');
			assert.equal(navigated[0].method, 'POST');
			assert.equal(
				navigated[0].contentType,
				'application/x-www-form-urlencoded',
			);

			const params = new URLSearchParams(navigated[0].body);
			assert.equal(params.get('csrf'), 'tok99');
			assert.equal(params.get('legend_keep'), 'in-legend');
			assert.equal(params.get('ext_field'), 'attached');
			assert.equal(params.get('action'), 'save');
			assert.equal(params.has('disabled_input'), false);
			assert.equal(params.has('disabled_select'), false);
		} finally {
			bridge.dispose();
			realm.dispose();
			doc.dispose();
		}
	});

	test('3. DuckDuckGo-style <a href> with <base href>, #hash -> hashchange, history.pushState / popstate, document.title -> onTitleChange, document.cookie -> onCookieChange', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const frameNavs = [];

		const frame = createShadowFrame(container, {
			tabId: 'ddg-nav',
			url: 'https://duckduckgo.com/',
			hostDocument: hostDoc,
			inProcess: true,
			onNavigate: (url, info) => {
				frameNavs.push({ url, method: info?.method ?? 'GET' });
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html>
				<html>
					<head>
						<base href="https://duckduckgo.com/lite/">
					</head>
					<body>
						<a id="rel-link" href="html?q=powermouse">Search Lite</a>
						<a id="hash-link" href="#results">Results</a>
					</body>
				</html>`,
				'https://duckduckgo.com/',
			);

			const navState = JSON.parse(
				await frame.eval(`(() => {
					window.__hashEvents = [];
					window.__popEvents = [];
					window.addEventListener('hashchange', (ev) => {
						window.__hashEvents.push({
							oldURL: ev.oldURL,
							newURL: ev.newURL,
							hash: location.hash,
						});
					});
					window.addEventListener('popstate', (ev) => {
						window.__popEvents.push({
							state: ev.state,
							href: location.href,
						});
					});

					// Relative <a href> resolves against <base href>.
					document.getElementById('rel-link').click();

					// Hash-only <a href="#results"> fires hashchange without triggering onNavigate.
					document.getElementById('hash-link').click();

					// history.pushState + history.back() -> popstate.
					history.pushState({ page: 1 }, '', '/?q=powermouse');
					history.pushState({ page: 2 }, '', '/?q=powermouse&p=2');
					const lenAfterPush = history.length;
					const hrefAfterPush = location.href;
					history.back();

					return JSON.stringify({
						lenAfterPush,
						hrefAfterPush,
						hashEvents: window.__hashEvents,
					});
				})()`),
			);

			await new Promise((resolve) => setTimeout(resolve, 15));

			const popRes = JSON.parse(
				await frame.eval(`JSON.stringify({
					hrefAfterBack: location.href,
					stateAfterBack: history.state,
					popEvents: window.__popEvents,
				})`),
			);

			assert.deepEqual(frameNavs, [
				{ url: 'https://duckduckgo.com/lite/html?q=powermouse', method: 'GET' },
			]);
			assert.equal(navState.hashEvents.length, 1);
			assert.equal(navState.hashEvents[0].oldURL, 'https://duckduckgo.com/');
			assert.equal(
				navState.hashEvents[0].newURL,
				'https://duckduckgo.com/#results',
			);
			assert.equal(navState.hashEvents[0].hash, '#results');
			assert.equal(navState.lenAfterPush, 4);
			assert.equal(
				navState.hrefAfterPush,
				'https://duckduckgo.com/?q=powermouse&p=2',
			);
			assert.equal(
				popRes.hrefAfterBack,
				'https://duckduckgo.com/?q=powermouse',
			);
			assert.deepEqual(popRes.stateAfterBack, { page: 1 });
			assert.equal(popRes.popEvents.length, 1);
			assert.deepEqual(popRes.popEvents[0].state, { page: 1 });
			assert.equal(
				popRes.popEvents[0].href,
				'https://duckduckgo.com/?q=powermouse',
			);
		} finally {
			frame.dispose();
		}

		// Verify document.title -> onTitleChange and document.cookie -> onCookieChange.
		const url = 'https://duckduckgo.com/?q=stomp';
		const doc = new VirtualDocument({ url });
		const styleEngine = new ScopedStyleEngine('ddg-meta');
		const realm = new StompRealm({
			id: 'ddg-meta',
			url,
			origin: 'https://duckduckgo.com',
			isolationMode: 'vm',
		});
		const titleUpdates = [];
		const cookieUpdates = [];

		const bridge = bindWorkerDomToRealm(realm, {
			doc,
			styleEngine,
			url,
			origin: 'https://duckduckgo.com',
			initialCookies: 'kl=wt-wt',
			onTitleChange: (title) => titleUpdates.push(title),
			onCookieChange: (cookieStr) => cookieUpdates.push(cookieStr),
		});

		try {
			doc.parseHTML(
				'<!doctype html><html><head><title>DuckDuckGo</title></head><body></body></html>',
			);
			const res = JSON.parse(
				realm.evaluate(`JSON.stringify((() => {
					document.title = 'stomp at DuckDuckGo';
					document.cookie = 'ae=d; path=/';
					document.cookie = 'ah=1; path=/';
					return {
						title: document.title,
						cookie: document.cookie,
					};
				})())`),
			);

			assert.equal(res.title, 'stomp at DuckDuckGo');
			assert.deepEqual(titleUpdates, ['stomp at DuckDuckGo']);
			assert.ok(res.cookie.includes('kl=wt-wt'), res.cookie);
			assert.ok(res.cookie.includes('ae=d'), res.cookie);
			assert.ok(res.cookie.includes('ah=1'), res.cookie);
			assert.equal(cookieUpdates.length, 2);
			assert.ok(cookieUpdates[1].includes('ae=d'));
			assert.ok(cookieUpdates[1].includes('ah=1'));
		} finally {
			bridge.dispose();
			realm.dispose();
			doc.dispose();
		}
	});

	test('4. YouTube-style Polymer/ShadyDOM compatibility, slots, customElements.upgrade, and single DOMContentLoaded on window', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');

		const frame = createShadowFrame(container, {
			tabId: 'yt-polymer-compat',
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
			hostDocument: hostDoc,
			inProcess: true,
		});

		try {
			frame.loadHTML(
				`<!doctype html>
				<html>
					<head>
						<script>
							window.__dclWindowCount = 0;
							window.__dclDocCount = 0;
							window.addEventListener('DOMContentLoaded', function() {
								window.__dclWindowCount += 1;
							});
							document.addEventListener('DOMContentLoaded', function() {
								window.__dclDocCount += 1;
							});
						</script>
					</head>
					<body>
						<div id="host-wrap"></div>
						<div id="upgrade-root"><ytd-card label="video"></ytd-card></div>
					</body>
				</html>`,
				'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
			);

			await new Promise((resolve) => setTimeout(resolve, 10));

			// 1. Verify DOMContentLoaded fired once on both window and document.
			const dclCounts = JSON.parse(
				await frame.eval(
					'JSON.stringify({ win: window.__dclWindowCount, doc: window.__dclDocCount })',
				),
			);
			assert.equal(dclCounts.win, 1);
			assert.equal(dclCounts.doc, 1);

			// 2. Verify Polymer/ShadyDOM prototype descriptor patching & slot / upgrade APIs.
			await frame.eval(`(() => {
				const patchLog = [];

				const origChildNodes = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes');
				const origParentNode = Object.getOwnPropertyDescriptor(Node.prototype, 'parentNode');
				const origFirstChild = Object.getOwnPropertyDescriptor(Node.prototype, 'firstChild');
				const origTextContent = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
				const origElemChildren = Object.getOwnPropertyDescriptor(Element.prototype, 'children');
				const origFragChildren = Object.getOwnPropertyDescriptor(DocumentFragment.prototype, 'children');
				const origWinAddEvent = Object.getOwnPropertyDescriptor(EventTarget.prototype, 'addEventListener');

				if (
					!origChildNodes?.configurable ||
					!origParentNode?.configurable ||
					!origFirstChild?.configurable ||
					!origTextContent?.configurable ||
					!origElemChildren?.configurable ||
					!origFragChildren?.configurable ||
					!origWinAddEvent?.configurable ||
					typeof Window.prototype.addEventListener !== 'function'
				) {
					throw new Error('Expected Polymer/ShadyDOM target descriptors to be configurable');
				}

				Object.defineProperty(Node.prototype, 'childNodes', {
					configurable: true,
					get() {
						patchLog.push('childNodes');
						return origChildNodes.get.call(this);
					},
				});
				Object.defineProperty(Node.prototype, 'parentNode', {
					configurable: true,
					get() {
						patchLog.push('parentNode');
						return origParentNode.get.call(this);
					},
				});
				Object.defineProperty(Node.prototype, 'firstChild', {
					configurable: true,
					get() {
						patchLog.push('firstChild');
						return origFirstChild.get.call(this);
					},
				});
				Object.defineProperty(Node.prototype, 'textContent', {
					configurable: true,
					get() {
						patchLog.push('get:textContent');
						return origTextContent.get.call(this);
					},
					set(v) {
						patchLog.push('set:textContent');
						origTextContent.set.call(this, v);
					},
				});
				Object.defineProperty(Element.prototype, 'children', {
					configurable: true,
					get() {
						patchLog.push('elem.children');
						return origElemChildren.get.call(this);
					},
				});
				Object.defineProperty(DocumentFragment.prototype, 'children', {
					configurable: true,
					get() {
						patchLog.push('frag.children');
						return origFragChildren.get.call(this);
					},
				});
				Object.defineProperty(EventTarget.prototype, 'addEventListener', {
					configurable: true,
					writable: true,
					value(type, fn, opts) {
						patchLog.push('win.addEventListener:' + type);
						return origWinAddEvent.value.call(this, type, fn, opts);
					},
				});

				const box = document.createElement('div');
				const span = document.createElement('span');
				box.appendChild(span);
				span.textContent = 'yt-shady';
				const frag = document.createDocumentFragment();
				frag.appendChild(document.createElement('b'));

				const readBack = {
					childNodesLen: box.childNodes.length,
					parentIsBox: span.parentNode === box,
					firstIsSpan: box.firstChild === span,
					text: span.textContent,
					elemChildrenLen: box.children.length,
					fragChildrenLen: frag.children.length,
				};
				window.addEventListener('yt-navigate-finish', () => {});

				// Restore original descriptors cleanly before slot/upgrade assertions.
				Object.defineProperty(Node.prototype, 'childNodes', origChildNodes);
				Object.defineProperty(Node.prototype, 'parentNode', origParentNode);
				Object.defineProperty(Node.prototype, 'firstChild', origFirstChild);
				Object.defineProperty(Node.prototype, 'textContent', origTextContent);
				Object.defineProperty(Element.prototype, 'children', origElemChildren);
				Object.defineProperty(DocumentFragment.prototype, 'children', origFragChildren);
				Object.defineProperty(EventTarget.prototype, 'addEventListener', origWinAddEvent);

				// Manual slot.assign() + assignedNodes({ flatten: true }) + slotchange
				const host = document.getElementById('host-wrap');
				const itemA = document.createElement('span');
				itemA.textContent = 'A';
				const itemB = document.createElement('span');
				itemB.textContent = 'B';
				host.appendChild(itemA);
				host.appendChild(itemB);

				const sr = host.attachShadow({ mode: 'open', slotAssignment: 'manual' });
				const innerHost = document.createElement('div');
				const innerSr = innerHost.attachShadow({ mode: 'open' });
				const outerSlot = document.createElement('slot');
				const innerSlot = document.createElement('slot');
				innerSlot.appendChild(outerSlot);
				innerSr.appendChild(innerSlot);
				sr.appendChild(outerSlot);

				// Direct manual slot in host shadowRoot + nested flattening test.
				const manualSlot = document.createElement('slot');
				sr.appendChild(manualSlot);
				window.__slotChangeCount = 0;
				manualSlot.addEventListener('slotchange', () => {
					window.__slotChangeCount += 1;
				});
				manualSlot.assign(itemB, itemA);
				const assignedTexts = manualSlot.assignedNodes().map((n) => n.textContent);

				// Nested slot flattening: outerSlot receives itemA; wrapperSlot wraps outerSlot.
				const flattenHost = document.createElement('div');
				const flatChild = document.createElement('p');
				flatChild.textContent = 'flat-ok';
				flattenHost.appendChild(flatChild);
				const flatSr = flattenHost.attachShadow({ mode: 'open', slotAssignment: 'manual' });
				const leafSlot = document.createElement('slot');
				const wrapperSlot = document.createElement('slot');
				wrapperSlot.appendChild(leafSlot);
				flatSr.appendChild(wrapperSlot);
				leafSlot.assign(flatChild);
				const flattenedTexts = wrapperSlot.assignedNodes({ flatten: true }).map((n) => n.textContent);

				// customElements.upgrade() on disconnected subtree containing <ytd-item>
				class YtdItem extends HTMLElement {
					constructor() {
						super();
						this.upgraded = true;
					}
				}
				const detached = document.createDocumentFragment();
				const rawEl = document.createElement('ytd-item');
				detached.appendChild(rawEl);
				customElements.define('ytd-item', YtdItem);
				const beforeExplicitUpgrade = rawEl instanceof YtdItem;
				customElements.upgrade(detached);
				const afterExplicitUpgrade = rawEl instanceof YtdItem && rawEl.upgraded === true;

				window.__polymerResults = {
					readBack,
					patchLog,
					assignedTexts,
					flattenedTexts,
					beforeExplicitUpgrade,
					afterExplicitUpgrade,
				};
			})()`);

			// Flush microtask queue so scheduled slotchange fires.
			await new Promise((resolve) => setTimeout(resolve, 10));

			const res = JSON.parse(
				await frame.eval(
					'JSON.stringify({ ...window.__polymerResults, slotChangeCount: window.__slotChangeCount })',
				),
			);

			assert.deepEqual(res.readBack, {
				childNodesLen: 1,
				parentIsBox: true,
				firstIsSpan: true,
				text: 'yt-shady',
				elemChildrenLen: 1,
				fragChildrenLen: 1,
			});
			assert.ok(res.patchLog.includes('childNodes'));
			assert.ok(res.patchLog.includes('parentNode'));
			assert.ok(res.patchLog.includes('firstChild'));
			assert.ok(res.patchLog.includes('set:textContent'));
			assert.ok(res.patchLog.includes('get:textContent'));
			assert.ok(res.patchLog.includes('elem.children'));
			assert.ok(res.patchLog.includes('frag.children'));
			assert.ok(
				res.patchLog.includes('win.addEventListener:yt-navigate-finish'),
			);

			assert.deepEqual(res.assignedTexts, ['B', 'A']);
			assert.deepEqual(res.flattenedTexts, ['flat-ok']);
			assert.equal(res.slotChangeCount, 1);
			assert.equal(res.beforeExplicitUpgrade, false);
			assert.equal(res.afterExplicitUpgrade, true);
		} finally {
			frame.dispose();
		}
	});
});
