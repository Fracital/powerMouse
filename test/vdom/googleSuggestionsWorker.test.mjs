import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { createShadowFrame } from '../../dist/vdom.mjs';

function createMockHostDocument() {
	let idCounter = 0;
	const docListeners = new Map();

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

	const docState = {
		activeElement: null,
	};

	function findShadowRoot(node) {
		let cur = node;
		while (cur) {
			if (cur.nodeType === 11) return cur;
			cur = cur.parentNode;
		}
		return null;
	}

	function makeNode(nodeType, tagName = '', namespaceURI = null) {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		let liveValue = '';
		let dirtyValue = false;
		let selStart = 0;
		let selEnd = 0;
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
			scrollTop: 0,
			scrollLeft: 0,
			ownerDocument: null,
			focusCalls: 0,
			blurCalls: 0,
			setAttrCalls: [],
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v));
			},
			get value() {
				return dirtyValue ? liveValue : (attrs.get('value') ?? '');
			},
			set value(v) {
				liveValue = String(v);
				dirtyValue = true;
				selStart = liveValue.length;
				selEnd = liveValue.length;
			},
			get selectionStart() {
				return selStart;
			},
			set selectionStart(v) {
				selStart = Number(v) || 0;
			},
			get selectionEnd() {
				return selEnd;
			},
			set selectionEnd(v) {
				selEnd = Number(v) || 0;
			},
			setSelectionRange(start, end) {
				selStart = Number(start) || 0;
				selEnd = Number(end) || 0;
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
				const k = String(name).toLowerCase();
				const v = String(value);
				attrs.set(k, v);
				this.setAttrCalls.push([k, v]);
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
			focus() {
				this.focusCalls += 1;
				docState.activeElement = this;
				const root = findShadowRoot(this);
				if (root) root.activeElement = this;
			},
			blur() {
				this.blurCalls += 1;
				if (docState.activeElement === this) docState.activeElement = null;
				const root = findShadowRoot(this);
				if (root && root.activeElement === this) root.activeElement = null;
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
			addEventListener(type, fn) {
				let list = listeners.get(type);
				if (!list) {
					list = [];
					listeners.set(type, list);
				}
				list.push(fn);
			},
			removeEventListener(type, fn) {
				const list = listeners.get(type);
				if (!list) return;
				const idx = list.indexOf(fn);
				if (idx !== -1) list.splice(idx, 1);
			},
			dispatchHostEvent(type, ev) {
				const list = listeners.get(type) ?? [];
				for (const fn of list.slice()) {
					fn(ev);
				}
			},
			attachShadow({ mode }) {
				const sr = makeNode(11);
				sr.mode = mode;
				sr.host = this;
				sr.activeElement = null;
				sr.adoptedStyleSheets = [];
				this.shadowRoot = sr;
				return sr;
			},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					width: 300,
					height: 40,
					top: 0,
					left: 0,
					right: 300,
					bottom: 40,
				};
			},
		};
		return node;
	}

	function findByTag(root, tag) {
		const upper = tag.toUpperCase();
		const out = [];
		const walk = (n) => {
			if (!n) return;
			if (n.nodeType === 1 && n.tagName === upper) out.push(n);
			for (const c of n.childNodes || []) walk(c);
		};
		walk(root);
		return out;
	}

	function findByRole(root, role) {
		const out = [];
		const walk = (n) => {
			if (!n) return;
			if (n.nodeType === 1 && n.getAttribute('role') === role) out.push(n);
			for (const c of n.childNodes || []) walk(c);
		};
		walk(root);
		return out;
	}

	const hostDoc = {
		get activeElement() {
			return docState.activeElement;
		},
		createElement(tag) {
			const el = makeNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createElementNS(ns, tag) {
			const el = makeNode(1, tag, ns);
			el.ownerDocument = hostDoc;
			return el;
		},
		createTextNode(text) {
			const t = makeNode(3);
			t.textContent = text;
			t.ownerDocument = hostDoc;
			return t;
		},
		createComment(text) {
			const c = makeNode(8);
			c.textContent = text;
			c.ownerDocument = hostDoc;
			return c;
		},
		addEventListener(type, fn) {
			let list = docListeners.get(type);
			if (!list) {
				list = [];
				docListeners.set(type, list);
			}
			list.push(fn);
		},
		removeEventListener(type, fn) {
			const list = docListeners.get(type);
			if (!list) return;
			const idx = list.indexOf(fn);
			if (idx !== -1) list.splice(idx, 1);
		},
		dispatchDocEvent(type, ev) {
			const list = docListeners.get(type) ?? [];
			for (const fn of list.slice()) {
				fn(ev);
			}
		},
		head: makeNode(1, 'head'),
		body: makeNode(1, 'body'),
		findByTag,
		findByRole,
	};
	return hostDoc;
}

const flush = (ms = 25) => new Promise((r) => setTimeout(r, ms));

describe('Google Search autocomplete suggestions and input/dropdown interactivity in Worker mode', () => {
	test('typing into <textarea name="q"> executes dynamic JSONP /complete/search script, fires onload, renders role="listbox", and re-fetches fresh JSONP on repeated queries', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const jsonpRequests = [];
		let jsonpVersion = 0;

		const frame = createShadowFrame(host, {
			url: 'https://www.google.com/',
			hostDocument: doc,
			inProcess: true,
			fetchResource: async (url) => {
				if (url.includes('/complete/search')) {
					jsonpRequests.push(url);
					jsonpVersion += 1;
					const parsed = new URL(url);
					const q = parsed.searchParams.get('q') ?? '';
					const cb = parsed.searchParams.get('callback') ?? 'google.sbox.p50';
					const payload = [
						q,
						[
							[`${q} weather v${jsonpVersion}`, 0, [512]],
							[`${q} news v${jsonpVersion}`, 0, [512]],
							[`${q} translate v${jsonpVersion}`, 0, [512]],
						],
					];
					return `window.${cb}(${JSON.stringify(payload)});`;
				}
				return '';
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><head></head><body>
				<form id="searchForm" action="/search" method="GET">
					<textarea name="q" id="searchQ" role="combobox" rows="1"></textarea>
					<ul id="suggestions" role="listbox" style="display:none"></ul>
				</form>
				<script>
					window.__events = [];
					window.__scriptLoads = 0;
					window.google = { sbox: {} };
					const ta = document.getElementById('searchQ');
					const ul = document.getElementById('suggestions');

					window.google.sbox.p50 = function(data) {
						const items = data[1] || [];
						ul.innerHTML = '';
						ul.style.display = items.length ? 'block' : 'none';
						for (const item of items) {
							const li = document.createElement('li');
							li.setAttribute('role', 'option');
							li.textContent = item[0];
							ul.appendChild(li);
						}
					};

					ta.addEventListener('beforeinput', (e) => {
						window.__events.push({
							type: 'beforeinput',
							inputType: e.inputType,
							data: e.data,
							val: ta.value,
							selStart: ta.selectionStart,
							selEnd: ta.selectionEnd,
						});
					});
					ta.addEventListener('input', (e) => {
						window.__events.push({
							type: 'input',
							inputType: e.inputType,
							data: e.data,
							val: ta.value,
							selStart: ta.selectionStart,
							selEnd: ta.selectionEnd,
						});
						const s = document.createElement('script');
						s.async = true;
						s.setAttribute('nonce', 'abc123');
						s.src = 'https://www.google.com/complete/search?q=' + encodeURIComponent(ta.value) + '&client=gws-wiz&callback=google.sbox.p50';
						s.onload = () => { window.__scriptLoads += 1; };
						document.head.appendChild(s);
					});
				</script>
				</body></html>`,
				'https://www.google.com/',
			);
			await flush(25);

			const qEl = doc.findByTag(host.shadowRoot, 'textarea')[0];
			assert.ok(qEl);
			qEl.focus();
			host.shadowRoot.dispatchHostEvent('focus', {
				type: 'focus',
				target: qEl,
				bubbles: false,
				cancelable: false,
			});

			// Type "hel"
			qEl.value = 'hel';
			qEl.setSelectionRange(3, 3);
			host.shadowRoot.dispatchHostEvent('beforeinput', {
				type: 'beforeinput',
				target: qEl,
				inputType: 'insertText',
				data: 'l',
				bubbles: true,
				cancelable: true,
			});
			host.shadowRoot.dispatchHostEvent('input', {
				type: 'input',
				target: qEl,
				inputType: 'insertText',
				data: 'l',
				bubbles: true,
				cancelable: false,
			});
			await flush(35);

			assert.equal(jsonpRequests.length, 1);
			assert.ok(jsonpRequests[0].includes('q=hel'));

			const events = JSON.parse(
				await frame.eval('JSON.stringify(window.__events)'),
			);
			assert.equal(events.length, 2);
			assert.deepEqual(events[0], {
				type: 'beforeinput',
				inputType: 'insertText',
				data: 'l',
				val: 'hel',
				selStart: 3,
				selEnd: 3,
			});
			assert.deepEqual(events[1], {
				type: 'input',
				inputType: 'insertText',
				data: 'l',
				val: 'hel',
				selStart: 3,
				selEnd: 3,
			});
			assert.equal(await frame.eval('window.__scriptLoads'), 1);

			const optionsV1 = doc.findByRole(host.shadowRoot, 'option');
			assert.equal(optionsV1.length, 3);
			assert.equal(optionsV1[0].textContent, 'hel weather v1');

			// Re-type the exact same query "hel" (e.g. after backspace + retype):
			// must NOT serve stale cached JSONP response from preloadedResources.
			host.shadowRoot.dispatchHostEvent('input', {
				type: 'input',
				target: qEl,
				inputType: 'insertText',
				data: 'l',
				bubbles: true,
				cancelable: false,
			});
			await flush(35);

			assert.equal(jsonpRequests.length, 2);
			assert.equal(await frame.eval('window.__scriptLoads'), 2);
			const optionsV2 = doc.findByRole(host.shadowRoot, 'option');
			assert.equal(optionsV2[0].textContent, 'hel weather v2');
		} finally {
			frame.dispose();
		}
	});

	test("XHR and fetch to /complete/search with Google )]}'\\n XSSI prefix parse cleanly and render suggestions", async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const xssiBody = `)]}'\n[[["typescript",0,[512]],["typescript handbook",0,[512]]]]`;

		const frame = createShadowFrame(host, {
			url: 'https://www.google.com/',
			hostDocument: doc,
			inProcess: true,
			fetchResource: async (url) => {
				if (url.includes('/complete/search')) {
					return xssiBody;
				}
				return '';
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><body>
				<ul id="xhrList" role="listbox"></ul>
				<ul id="fetchList" role="listbox"></ul>
				<script>
					window.__xhrDone = false;
					window.__fetchDone = false;

					const xhr = new XMLHttpRequest();
					xhr.open('GET', '/complete/search?q=type&client=gws-wiz&xssi=t');
					xhr.onload = function() {
						const raw = xhr.responseText;
						const cleaned = raw.startsWith(")]}'") ? raw.slice(raw.indexOf('\\n') + 1) : raw;
						const parsed = JSON.parse(cleaned);
						const list = document.getElementById('xhrList');
						for (const row of parsed[0]) {
							const li = document.createElement('li');
							li.setAttribute('role', 'option');
							li.textContent = 'xhr:' + row[0];
							list.appendChild(li);
						}
						window.__xhrDone = true;
					};
					xhr.send();

					fetch('/complete/search?q=type&client=gws-wiz&xssi=t')
						.then((r) => r.text())
						.then((raw) => {
							const cleaned = raw.startsWith(")]}'") ? raw.slice(raw.indexOf('\\n') + 1) : raw;
							const parsed = JSON.parse(cleaned);
							const list = document.getElementById('fetchList');
							for (const row of parsed[0]) {
								const li = document.createElement('li');
								li.setAttribute('role', 'option');
								li.textContent = 'fetch:' + row[0];
								list.appendChild(li);
							}
							window.__fetchDone = true;
						});
				</script>
				</body></html>`,
				'https://www.google.com/',
			);
			await flush(40);

			assert.equal(await frame.eval('window.__xhrDone'), true);
			assert.equal(await frame.eval('window.__fetchDone'), true);

			const opts = doc
				.findByRole(host.shadowRoot, 'option')
				.map((el) => el.textContent);
			assert.deepEqual(opts, [
				'xhr:typescript',
				'xhr:typescript handbook',
				'fetch:typescript',
				'fetch:typescript handbook',
			]);
		} finally {
			frame.dispose();
		}
	});

	test('clicking a role="option" suggestion prevents mousedown blur and selects/submits; ArrowDown/ArrowUp + Enter selects via keyboard', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const navigations = [];

		const frame = createShadowFrame(host, {
			url: 'https://www.google.com/',
			hostDocument: doc,
			inProcess: true,
			onNavigate: (url, info) => navigations.push({ url, info }),
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><body>
				<form id="f" action="/search" method="GET">
					<textarea name="q" id="q" role="combobox" rows="1"></textarea>
					<ul id="lb" role="listbox">
						<li role="option" id="opt0"><span>alpha query</span></li>
						<li role="option" id="opt1"><span>beta query</span></li>
					</ul>
				</form>
				<script>
					const q = document.getElementById('q');
					const form = document.getElementById('f');
					const opts = Array.from(document.querySelectorAll('[role="option"]'));
					let activeIdx = -1;
					window.__blurCount = 0;

					q.addEventListener('blur', () => { window.__blurCount += 1; });

					opts.forEach((opt) => {
						opt.addEventListener('click', () => {
							q.value = opt.textContent;
							form.submit();
						});
					});

					q.addEventListener('keydown', (e) => {
						if (e.key === 'ArrowDown') {
							e.preventDefault();
							activeIdx = (activeIdx + 1) % opts.length;
							opts.forEach((o, i) => o.setAttribute('aria-selected', i === activeIdx ? 'true' : 'false'));
							q.value = opts[activeIdx].textContent;
						} else if (e.key === 'ArrowUp') {
							e.preventDefault();
							activeIdx = (activeIdx - 1 + opts.length) % opts.length;
							opts.forEach((o, i) => o.setAttribute('aria-selected', i === activeIdx ? 'true' : 'false'));
							q.value = opts[activeIdx].textContent;
						}
					});
				</script>
				</body></html>`,
				'https://www.google.com/',
			);
			await flush(25);

			const qEl = doc.findByTag(host.shadowRoot, 'textarea')[0];
			const options = doc.findByRole(host.shadowRoot, 'option');
			assert.equal(options.length, 2);
			const opt1Span = options[1].childNodes[0];

			// Focus textarea
			qEl.focus();
			host.shadowRoot.dispatchHostEvent('focus', {
				type: 'focus',
				target: qEl,
				bubbles: false,
				cancelable: false,
			});
			await flush(15);
			assert.equal(host.shadowRoot.activeElement, qEl);

			// pointerdown + mousedown on nested <span> inside li[role="option"]
			let mousedownDefaultPrevented = false;
			host.shadowRoot.dispatchHostEvent('pointerdown', {
				type: 'pointerdown',
				target: opt1Span,
				bubbles: true,
				cancelable: true,
				preventDefault() {},
			});
			host.shadowRoot.dispatchHostEvent('mousedown', {
				type: 'mousedown',
				target: opt1Span,
				bubbles: true,
				cancelable: true,
				preventDefault() {
					mousedownDefaultPrevented = true;
				},
			});

			// mousedown MUST preventDefault() and activeElement MUST remain qEl!
			assert.equal(mousedownDefaultPrevented, true);
			assert.equal(host.shadowRoot.activeElement, qEl);
			assert.equal(qEl.blurCalls, 0);

			// click selects the suggestion and submits
			host.shadowRoot.dispatchHostEvent('click', {
				type: 'click',
				target: opt1Span,
				bubbles: true,
				cancelable: true,
			});
			await flush(25);
			assert.equal(qEl.value, 'beta query');
			assert.equal(navigations.length, 1);
			assert.equal(
				navigations[0].url,
				'https://www.google.com/search?q=beta+query',
			);

			// Keyboard ArrowDown -> ArrowDown -> ArrowUp -> Enter selects opt0 ("alpha query")
			host.shadowRoot.dispatchHostEvent('keydown', {
				type: 'keydown',
				target: qEl,
				key: 'ArrowDown',
				code: 'ArrowDown',
				keyCode: 40,
				which: 40,
				bubbles: true,
				cancelable: true,
			});
			await flush(15);
			assert.equal(qEl.value, 'alpha query');
			assert.equal(options[0].getAttribute('aria-selected'), 'true');

			host.shadowRoot.dispatchHostEvent('keydown', {
				type: 'keydown',
				target: qEl,
				key: 'ArrowDown',
				code: 'ArrowDown',
				keyCode: 40,
				which: 40,
				bubbles: true,
				cancelable: true,
			});
			await flush(15);
			assert.equal(qEl.value, 'beta query');
			assert.equal(options[1].getAttribute('aria-selected'), 'true');

			host.shadowRoot.dispatchHostEvent('keydown', {
				type: 'keydown',
				target: qEl,
				key: 'ArrowUp',
				code: 'ArrowUp',
				keyCode: 38,
				which: 38,
				bubbles: true,
				cancelable: true,
			});
			await flush(15);
			assert.equal(qEl.value, 'alpha query');

			host.shadowRoot.dispatchHostEvent('keydown', {
				type: 'keydown',
				target: qEl,
				key: 'Enter',
				code: 'Enter',
				keyCode: 13,
				which: 13,
				bubbles: true,
				cancelable: true,
			});
			await flush(25);
			assert.equal(navigations.length, 2);
			assert.equal(
				navigations[1].url,
				'https://www.google.com/search?q=alpha+query',
			);
		} finally {
			frame.dispose();
		}
	});

	test('live input value and caret are preserved against stale VALUE_SYNC / SET_ATTR echoes while typing, while programmatic updates still sync', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');

		const frame = createShadowFrame(host, {
			url: 'https://www.google.com/',
			hostDocument: doc,
			inProcess: true,
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><body>
				<input id="q" name="q" type="text" value="" />
				<script>
					const q = document.getElementById('q');
					window.__compositions = [];
					window.__docSelChanges = 0;
					q.addEventListener('compositionstart', (e) => window.__compositions.push(['start', e.data]));
					q.addEventListener('compositionupdate', (e) => window.__compositions.push(['update', e.data]));
					q.addEventListener('compositionend', (e) => window.__compositions.push(['end', e.data]));
					document.addEventListener('selectionchange', () => {
						window.__docSelChanges += 1;
					});
				</script>
				</body></html>`,
				'https://www.google.com/',
			);
			await flush(25);

			const inp = doc.findByTag(host.shadowRoot, 'input')[0];
			assert.ok(inp);
			inp.focus();
			host.shadowRoot.dispatchHostEvent('focus', {
				type: 'focus',
				target: inp,
				bubbles: false,
				cancelable: false,
			});

			// User rapidly types "w" -> "we" -> "wea" with caret at 2 (middle edit)
			inp.value = 'w';
			inp.setSelectionRange(1, 1);
			host.shadowRoot.dispatchHostEvent('input', {
				type: 'input',
				target: inp,
				inputType: 'insertText',
				data: 'w',
				bubbles: true,
				cancelable: false,
			});

			inp.value = 'wea';
			inp.setSelectionRange(2, 2);
			host.shadowRoot.dispatchHostEvent('input', {
				type: 'input',
				target: inp,
				inputType: 'insertText',
				data: 'e',
				bubbles: true,
				cancelable: false,
			});
			await flush(20);

			// Simulate a stale worker echo trying to set value back to "w"
			await frame.eval(`document.getElementById('q').value = 'w';`);
			await frame.eval(
				`document.getElementById('q').setAttribute('value', 'w');`,
			);
			await flush(25);

			// Host input must keep "wea" and caret at (2, 2)!
			assert.equal(inp.value, 'wea');
			assert.equal(inp.selectionStart, 2);
			assert.equal(inp.selectionEnd, 2);

			// Intentional programmatic value change (not in stale user typing history) MUST apply
			await frame.eval(
				`document.getElementById('q').value = 'weather forecast';`,
			);
			await flush(25);
			assert.equal(inp.value, 'weather forecast');

			// Composition events + document selectionchange forwarding
			host.shadowRoot.dispatchHostEvent('compositionstart', {
				type: 'compositionstart',
				target: inp,
				data: '',
				bubbles: true,
				cancelable: true,
			});
			host.shadowRoot.dispatchHostEvent('compositionupdate', {
				type: 'compositionupdate',
				target: inp,
				data: 'にほ',
				bubbles: true,
				cancelable: false,
			});
			host.shadowRoot.dispatchHostEvent('compositionend', {
				type: 'compositionend',
				target: inp,
				data: '日本',
				bubbles: true,
				cancelable: false,
			});

			inp.setSelectionRange(1, 4);
			doc.dispatchDocEvent('selectionchange', {
				type: 'selectionchange',
				bubbles: false,
				cancelable: false,
			});
			await flush(25);

			assert.deepEqual(
				JSON.parse(await frame.eval('JSON.stringify(window.__compositions)')),
				[
					['start', ''],
					['update', 'にほ'],
					['end', '日本'],
				],
			);
			assert.ok((await frame.eval('window.__docSelChanges')) >= 1);
			assert.equal(
				await frame.eval('document.getElementById("q").selectionStart'),
				1,
			);
			assert.equal(
				await frame.eval('document.getElementById("q").selectionEnd'),
				4,
			);
		} finally {
			frame.dispose();
		}
	});

	test('Google /complete/s XSSI pipeline with Closure inert-doc sanitizer (document.createTextNode -> inertDoc fragment -> XMLSerializer) populates visible role="option" items and unhides jsname="UUbT9"', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const xssiBody = `)]}'\n[[["weather\\u003cb\\u003e washington\\u003c/b\\u003e",0,[512]],["weather\\u003cb\\u003e tomorrow\\u003c/b\\u003e",0,[512]],["weather\\u003cb\\u003e radar\\u003c/b\\u003e",0,[512]]]]`;
		const requests = [];

		const frame = createShadowFrame(host, {
			url: 'https://www.google.com/',
			hostDocument: doc,
			inProcess: true,
			fetchResource: async (url) => {
				requests.push(url);
				if (url.includes('/complete/s')) {
					return xssiBody;
				}
				return '';
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><body>
				<form action="/search" method="GET">
					<textarea name="q" id="searchQ" role="combobox" rows="1"></textarea>
					<div jsname="UUbT9" id="dropdown" style="display: none;">
						<ul role="listbox" id="lb"></ul>
					</div>
				</form>
				<script>
					window.__acError = null;
					const ta = document.getElementById('searchQ');
					const dropdown = document.getElementById('dropdown');
					const lb = document.getElementById('lb');

					// Replicates Google's Closure sanitizer (_.qd + _.iGa):
					// parses HTML in an inert HTMLDocument, appends main-document text nodes
					// into an inert-document DocumentFragment, and serializes via XMLSerializer.
					function sanitizeGoogleSuggestionHtml(rawHtml) {
						const inertDoc = document.implementation.createHTMLDocument('');
						const src = inertDoc.createElement('div');
						src.innerHTML = rawHtml;
						const walker = document.createTreeWalker(src, 5);
						const frag = inertDoc.createDocumentFragment();
						let curParent = frag;
						let node = walker.nextNode();
						while (node !== null) {
							let out;
							if (node.nodeType === 3) {
								out = document.createTextNode(node.data);
							} else {
								out = inertDoc.createElement(node.tagName.toLowerCase());
							}
							curParent.appendChild(out);
							if (walker.firstChild()) {
								curParent = out;
								node = walker.currentNode;
							} else {
								node = null;
								while (true) {
									if (walker.nextSibling()) {
										node = walker.currentNode;
										break;
									}
									if (!walker.parentNode()) break;
									curParent = curParent.parentNode;
								}
							}
						}
						inertDoc.body.appendChild(frag);
						const serialized = new XMLSerializer().serializeToString(inertDoc.body);
						return serialized.slice(serialized.indexOf('>') + 1, serialized.lastIndexOf('</'));
					}

					ta.addEventListener('input', () => {
						const xhr = new XMLHttpRequest();
						xhr.open('GET', '/complete/s?q=' + encodeURIComponent(ta.value) + '&cp=' + ta.value.length + '&client=gws-wiz&xssi=t');
						xhr.onreadystatechange = function() {
							if (xhr.readyState !== 4 || xhr.status !== 200) return;
							try {
								const raw = xhr.responseText;
								const cleaned = raw.startsWith(")]}'") ? raw.slice(raw.indexOf('\\n') + 1) : raw;
								const parsed = JSON.parse(cleaned);
								const items = parsed[0] || [];
								lb.innerHTML = '';
								for (const row of items) {
									const li = document.createElement('li');
									const opt = document.createElement('div');
									opt.setAttribute('role', 'option');
									const span = document.createElement('span');
									span.innerHTML = sanitizeGoogleSuggestionHtml(row[0]);
									opt.appendChild(span);
									li.appendChild(opt);
									lb.appendChild(li);
								}
								dropdown.style.display = items.length ? '' : 'none';
							} catch (err) {
								window.__acError = String(err);
							}
						};
						xhr.send();
					});
				</script>
				</body></html>`,
				'https://www.google.com/',
			);
			await flush(30);

			const qEl = doc.findByTag(host.shadowRoot, 'textarea')[0];
			assert.ok(qEl);
			qEl.focus();
			qEl.value = 'weather';
			qEl.setSelectionRange(7, 7);
			host.shadowRoot.dispatchHostEvent('input', {
				type: 'input',
				target: qEl,
				inputType: 'insertText',
				data: 'r',
				bubbles: true,
				cancelable: false,
			});
			await flush(45);

			assert.equal(await frame.eval('window.__acError'), null);
			assert.ok(requests.some((u) => u.includes('/complete/s?q=weather')));

			// Dropdown must be unhidden in BOTH VDOM and Host DOM
			assert.equal(
				await frame.eval('document.getElementById("dropdown").style.display'),
				'',
			);
			const hostDropdown = doc
				.findByTag(host.shadowRoot, 'div')
				.find((el) => el.getAttribute('jsname') === 'UUbT9');
			assert.ok(hostDropdown);
			assert.equal(hostDropdown.style.getPropertyValue('display'), '');

			// Options must contain real suggestion text in Host DOM
			const hostOptions = doc.findByRole(host.shadowRoot, 'option');
			assert.equal(hostOptions.length, 3);
			assert.deepEqual(
				hostOptions.map((o) => o.textContent),
				['weather washington', 'weather tomorrow', 'weather radar'],
			);
		} finally {
			frame.dispose();
		}
	});

	test('stale pre-edit empty VALUE_SYNC after focus + immediate typing does not wipe user input', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const frame = createShadowFrame(host, {
			url: 'https://www.google.com/',
			hostDocument: doc,
			inProcess: true,
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><body>
				<textarea id="q" name="q" rows="1"></textarea>
				</body></html>`,
				'https://www.google.com/',
			);
			await flush(25);

			const qEl = doc.findByTag(host.shadowRoot, 'textarea')[0];
			assert.ok(qEl);

			// Focus empty textarea (seeds pre-edit value "" in recentUserValues)
			qEl.focus();
			host.shadowRoot.dispatchHostEvent('focus', {
				type: 'focus',
				target: qEl,
				bubbles: false,
				cancelable: false,
			});

			// User immediately starts typing "cats"
			qEl.value = 'cats';
			qEl.setSelectionRange(4, 4);
			host.shadowRoot.dispatchHostEvent('input', {
				type: 'input',
				target: qEl,
				inputType: 'insertText',
				data: 's',
				bubbles: true,
				cancelable: false,
			});
			await flush(15);

			// Stale worker VALUE_SYNC echoing the pre-edit empty string "" must NOT wipe "cats"
			await frame.eval(`document.getElementById('q').value = '';`);
			await flush(20);
			assert.equal(qEl.value, 'cats');
			assert.equal(qEl.selectionStart, 4);
			assert.equal(qEl.selectionEnd, 4);

			// After Escape clears the guard, a programmatic clear DOES take effect
			host.shadowRoot.dispatchHostEvent('keydown', {
				type: 'keydown',
				target: qEl,
				key: 'Escape',
				code: 'Escape',
				keyCode: 27,
				which: 27,
				bubbles: true,
				cancelable: true,
			});
			await frame.eval(`document.getElementById('q').value = 'cleared';`);
			await flush(20);
			assert.equal(qEl.value, 'cleared');
		} finally {
			frame.dispose();
		}
	});

	test('hovering a role="option" suggestion forwards mouseover/mouseout/pointerover/pointerout with relatedTarget, synthesizes non-bubbling mouseenter/mouseleave without double-firing, and applies .sbhl highlight', async () => {
		const { scopeCSS } = await import('../../dist/vdom.mjs');
		const doc = createMockHostDocument();
		const host = doc.createElement('div');

		const frame = createShadowFrame(host, {
			url: 'https://www.google.com/',
			hostDocument: doc,
			inProcess: true,
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><head><style>
					li[role="option"]:hover, li[role="option"].sbhl, li[role="option"][aria-selected="true"] { background: #eee; }
					form:focus-within textarea:focus-visible { outline: 2px solid #1a73e8; }
				</style></head><body>
				<form id="f">
					<textarea name="q" id="q" role="combobox" rows="1"></textarea>
					<ul id="lb" role="listbox">
						<li role="option" id="opt0" class="sbct"><span id="sp0">weather today</span></li>
						<li role="option" id="opt1" class="sbct"><span id="sp1">weather tomorrow</span></li>
					</ul>
				</form>
				<script>
					window.__hoverLog = [];
					const lb = document.getElementById('lb');
					const opts = [document.getElementById('opt0'), document.getElementById('opt1')];

					lb.addEventListener('mouseenter', (e) => {
						window.__hoverLog.push(['enter', 'lb', e.bubbles, e.relatedTarget ? e.relatedTarget.id : null]);
					});
					lb.addEventListener('mouseleave', (e) => {
						window.__hoverLog.push(['leave', 'lb', e.bubbles, e.relatedTarget ? e.relatedTarget.id : null]);
					});
					opts.forEach((opt) => {
						opt.addEventListener('mouseenter', (e) => {
							window.__hoverLog.push(['enter', opt.id, e.bubbles, e.relatedTarget ? e.relatedTarget.id : null]);
							opts.forEach((o) => o.classList.remove('sbhl'));
							opt.classList.add('sbhl');
						});
						opt.addEventListener('mouseleave', (e) => {
							window.__hoverLog.push(['leave', opt.id, e.bubbles, e.relatedTarget ? e.relatedTarget.id : null]);
							opt.classList.remove('sbhl');
						});
						opt.addEventListener('mouseover', (e) => {
							window.__hoverLog.push(['over', opt.id, e.target.id, e.bubbles, e.relatedTarget ? e.relatedTarget.id : null]);
						});
						opt.addEventListener('pointerenter', (e) => {
							window.__hoverLog.push(['penter', opt.id, e.bubbles, e.pointerType]);
						});
					});
				</script>
				</body></html>`,
				'https://www.google.com/',
			);
			await flush(25);

			const options = doc.findByRole(host.shadowRoot, 'option');
			assert.equal(options.length, 2);
			const opt0 = options[0];
			const opt1 = options[1];
			const sp0 = opt0.childNodes[0];
			const sp1 = opt1.childNodes[0];

			// Simulate browser moving mouse into sp0 inside opt0:
			// browser fires pointerover -> pointerenter -> mouseover -> mouseenter in the same turn.
			host.shadowRoot.dispatchHostEvent('pointerover', {
				type: 'pointerover',
				target: sp0,
				relatedTarget: null,
				pointerType: 'mouse',
				pointerId: 1,
				isPrimary: true,
				bubbles: true,
				cancelable: true,
			});
			host.shadowRoot.dispatchHostEvent('pointerenter', {
				type: 'pointerenter',
				target: opt0,
				relatedTarget: null,
				pointerType: 'mouse',
				bubbles: false,
				cancelable: false,
			});
			host.shadowRoot.dispatchHostEvent('mouseover', {
				type: 'mouseover',
				target: sp0,
				relatedTarget: null,
				bubbles: true,
				cancelable: true,
			});
			host.shadowRoot.dispatchHostEvent('mouseenter', {
				type: 'mouseenter',
				target: opt0,
				relatedTarget: null,
				bubbles: false,
				cancelable: false,
			});
			await flush(25);

			assert.ok(
				opt0.className.split(/\s+/).includes('sbhl'),
				'hovering opt0 must apply .sbhl highlight class on host DOM',
			);
			assert.ok(!opt1.className.split(/\s+/).includes('sbhl'));

			// Now move mouse from sp0 to sp1 (both inside lb):
			// lb must NOT fire leave/enter; opt0 must fire leave (relatedTarget=sp1);
			// opt1 must fire enter (relatedTarget=sp0) and receive .sbhl.
			host.shadowRoot.dispatchHostEvent('mouseout', {
				type: 'mouseout',
				target: sp0,
				relatedTarget: sp1,
				bubbles: true,
				cancelable: true,
			});
			host.shadowRoot.dispatchHostEvent('mouseleave', {
				type: 'mouseleave',
				target: opt0,
				relatedTarget: sp1,
				bubbles: false,
				cancelable: false,
			});
			host.shadowRoot.dispatchHostEvent('mouseover', {
				type: 'mouseover',
				target: sp1,
				relatedTarget: sp0,
				bubbles: true,
				cancelable: true,
			});
			host.shadowRoot.dispatchHostEvent('mouseenter', {
				type: 'mouseenter',
				target: opt1,
				relatedTarget: sp0,
				bubbles: false,
				cancelable: false,
			});
			await flush(25);

			assert.ok(!opt0.className.split(/\s+/).includes('sbhl'));
			assert.ok(
				opt1.className.split(/\s+/).includes('sbhl'),
				'moving hover to opt1 must switch .sbhl highlight to opt1',
			);

			const log = JSON.parse(
				await frame.eval('JSON.stringify(window.__hoverLog)'),
			);
			// Verify no double-firing of mouseenter/pointerenter and proper ordering:
			assert.deepEqual(
				log.filter((e) => e[0] === 'penter'),
				[['penter', 'opt0', false, 'mouse']],
			);
			assert.deepEqual(
				log.filter((e) => e[0] === 'enter'),
				[
					['enter', 'lb', false, null],
					['enter', 'opt0', false, null],
					['enter', 'opt1', false, 'sp0'],
				],
			);
			assert.deepEqual(
				log.filter((e) => e[0] === 'leave'),
				[['leave', 'opt0', false, 'sp1']],
			);
			assert.deepEqual(
				log.filter((e) => e[0] === 'over'),
				[
					['over', 'opt0', 'sp0', true, null],
					['over', 'opt1', 'sp1', true, 'sp0'],
				],
			);

			// Verify ScopedCSS preserves :hover, :focus-within, :focus-visible, [aria-selected="true"]
			const scoped = scopeCSS(
				'body li[role="option"]:hover, .sbct[aria-selected="true"], form:focus-within textarea:focus-visible { background: #eee; }',
				{ instanceId: 'g-hover' },
			);
			assert.ok(
				scoped.css.includes('div:where(.vdom-body) li[role="option"]:hover'),
			);
			assert.ok(scoped.css.includes('.sbct[aria-selected="true"]'));
			assert.ok(
				scoped.css.includes('form:focus-within textarea:focus-visible'),
			);
		} finally {
			frame.dispose();
		}
	});

	test('Controller builds content-hashed vdomWorker.js?<sha256> URL to prevent stale cached worker across deploys', () => {
		const vdomWorkerBytes = readFileSync(
			new URL('../../dist/vdomWorker.js', import.meta.url),
		);
		const expectedHash = createHash('sha256')
			.update(vdomWorkerBytes)
			.digest('hex')
			.slice(0, 16);
		const controllerText = readFileSync(
			new URL('../../dist/controller.mjs', import.meta.url),
			'utf8',
		);
		assert.ok(
			controllerText.includes(expectedHash),
			`dist/controller.mjs must embed dist/vdomWorker.js hash (${expectedHash}) so browsers never reuse a stale cached vdomWorker.js`,
		);
	});
});
