import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createShadowFrame, scopeCSS } from '../../dist/vdom.mjs';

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
			_listeners: listeners,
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
				if (child.parentNode) {
					const idx = child.parentNode.childNodes.indexOf(child);
					if (idx !== -1) child.parentNode.childNodes.splice(idx, 1);
				}
				const idx = this.childNodes.indexOf(ref);
				child.parentNode = this;
				if (idx === -1) this.childNodes.push(child);
				else this.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) this.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			remove() {
				if (this.parentNode) this.parentNode.removeChild(this);
			},
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type).add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
			dispatchEvent(ev) {
				let cur = node;
				while (cur) {
					for (const fn of [...(cur._listeners?.get(ev.type) ?? [])]) {
						fn(ev);
					}
					cur = cur.parentNode || (ev.composed ? cur.host : null) || null;
				}
				return true;
			},
			attachShadow() {
				const sr = makeNode(11, '#shadow-root');
				sr.host = node;
				sr.adoptedStyleSheets = [];
				node.shadowRoot = sr;
				return sr;
			},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					width: 1280,
					height: 800,
					top: 0,
					left: 0,
					right: 1280,
					bottom: 800,
				};
			},
			focus() {},
			blur() {},
			click() {},
			querySelector() {
				return null;
			},
			querySelectorAll() {
				return [];
			},
		};
		return node;
	}

	const doc = {
		nodeType: 9,
		body: makeNode(1, 'BODY'),
		head: makeNode(1, 'HEAD'),
		createElement: (tag) => makeNode(1, tag),
		createElementNS: (_ns, tag) => makeNode(1, tag),
		createTextNode: (t) => {
			const n = makeNode(3);
			n.textContent = t;
			return n;
		},
		createComment: (t) => {
			const n = makeNode(8);
			n.textContent = t;
			return n;
		},
		createDocumentFragment: () => makeNode(11),
		addEventListener() {},
		removeEventListener() {},
	};
	return doc;
}

function findHostNodes(root, predicate, out = []) {
	if (!root) return out;
	if (predicate(root)) out.push(root);
	for (const child of root.childNodes || []) {
		findHostNodes(child, predicate, out);
	}
	if (root.shadowRoot) {
		findHostNodes(root.shadowRoot, predicate, out);
	}
	return out;
}

describe('DuckDuckGo Worker-Mode & STomp compatibility', () => {
	it('preserves React _valueTracker on controlled <textarea> so homepage autocomplete and Enter submit work via host events', async () => {
		const doc = createFakeHostDocument();
		const container = doc.createElement('div');
		doc.body.appendChild(container);
		const navs = [];
		const fetchedUrls = [];

		const homeHtml = `<!doctype html>
<html>
<head><title>DuckDuckGo</title></head>
<body>
	<div id="__next">
		<form id="searchbox_homepage" action="/" method="GET">
			<input type="hidden" name="ia" value="web" />
			<input type="hidden" name="t" value="h_" />
			<textarea name="q" aria-label="Search with DuckDuckGo"></textarea>
			<button type="submit" aria-label="Search">Search</button>
			<ul id="suggestions" role="listbox"></ul>
		</form>
	</div>
	<script>
		(function () {
			var ta = document.querySelector('textarea[name="q"]');
			var form = document.getElementById('searchbox_homepage');
			var list = document.getElementById('suggestions');
			// Emulate React's trackValueOnNode() instance property wrapper.
			var protoDesc = Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				'value'
			);
			var trackedValue = '';
			Object.defineProperty(ta, 'value', {
				configurable: true,
				get: function () {
					return protoDesc.get.call(this);
				},
				set: function (v) {
					trackedValue = '' + v;
					protoDesc.set.call(this, v);
				},
			});

			var stateQuery = '';
			ta.addEventListener('input', function () {
				var nextVal = ta.value;
				// React ChangeEventPlugin only fires onChange when trackedValue differs!
				if (trackedValue === nextVal) return;
				trackedValue = nextVal;
				stateQuery = nextVal;
				fetch('/ac/?q=' + encodeURIComponent(stateQuery) + '&type=list')
					.then(function (r) { return r.json(); })
					.then(function (data) {
						list.innerHTML = '';
						var items = Array.isArray(data && data[1]) ? data[1] : [];
						for (var i = 0; i < items.length; i++) {
							var li = document.createElement('li');
							li.setAttribute('role', 'option');
							li.textContent = items[i];
							list.appendChild(li);
						}
					});
			});

			ta.addEventListener('keydown', function (ev) {
				if (ev.key === 'Enter' && !ev.shiftKey) {
					ev.preventDefault();
					if (!stateQuery.trim()) return;
					form.submit();
				}
			});
		})();
	</script>
</body>
</html>`;

		const frame = createShadowFrame(container, {
			hostDocument: doc,
			inlineWorker: true,
			viewportWidth: 1280,
			viewportHeight: 800,
			fetchHtml: async (url) => ({
				html: homeHtml,
				url,
				status: 200,
				headers: { 'content-type': 'text/html; charset=utf-8' },
			}),
			fetchBinaryResource: async (url) => {
				fetchedUrls.push(url);
				if (url.includes('/ac/?q=weather')) {
					const payload = JSON.stringify([
						'weather',
						['weather', 'weather radar', 'weather channel'],
					]);
					return {
						status: 200,
						statusText: 'OK',
						url,
						headers: { 'content-type': 'application/json' },
						body: new TextEncoder().encode(payload),
					};
				}
				return {
					status: 404,
					statusText: 'Not Found',
					url,
					headers: {},
					body: new Uint8Array(),
				};
			},
			onNavigate: (url, info) => navs.push({ url, info }),
		});

		try {
			await frame.navigate('https://duckduckgo.com/');
			await flushMicrotasks(20);

			const hostTa = findHostNodes(
				container,
				(n) => n.tagName === 'TEXTAREA',
			)[0];
			assert.ok(hostTa, 'expected host <textarea> inside ViewportHost');

			hostTa.value = 'weather';
			hostTa.selectionStart = 7;
			hostTa.selectionEnd = 7;
			hostTa.dispatchEvent({
				type: 'input',
				target: hostTa,
				data: 'r',
				inputType: 'insertText',
				bubbles: true,
				cancelable: false,
				stopPropagation() {},
				preventDefault() {},
				composedPath: () => [hostTa, container.shadowRoot],
			});

			await new Promise((r) => setTimeout(r, 60));

			assert.ok(
				fetchedUrls.some((u) => u.includes('/ac/?q=weather')),
				`expected /ac/ autocomplete fetch, got ${JSON.stringify(fetchedUrls)}`,
			);
			const renderedSuggestions = JSON.parse(
				String(
					await frame.eval(
						'JSON.stringify([...document.querySelectorAll("[role=option]")].map(e => e.textContent))',
					),
				),
			);
			assert.deepEqual(renderedSuggestions, [
				'weather',
				'weather radar',
				'weather channel',
			]);

			hostTa.dispatchEvent({
				type: 'keydown',
				target: hostTa,
				key: 'Enter',
				code: 'Enter',
				keyCode: 13,
				which: 13,
				bubbles: true,
				cancelable: true,
				stopPropagation() {},
				preventDefault() {},
				composedPath: () => [hostTa, container.shadowRoot],
			});

			await new Promise((r) => setTimeout(r, 60));

			assert.equal(navs.length, 1, 'expected Enter to submit search form');
			assert.equal(
				navs[0].url,
				'https://duckduckgo.com/?ia=web&t=h_&q=weather',
			);
			assert.equal(navs[0].info?.method, 'GET');
		} finally {
			frame.dispose();
		}
	});

	it('preserves React _valueTracker on controlled checkbox via _syncCheckedFromHost', async () => {
		const doc = createFakeHostDocument();
		const container = doc.createElement('div');
		doc.body.appendChild(container);

		const html = `<!doctype html>
<html><body>
	<input id="toggle" type="checkbox" />
	<script>
		(function () {
			var cb = document.getElementById('toggle');
			var protoDesc = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				'checked'
			);
			var tracked = false;
			window.__onChangeFired = 0;
			Object.defineProperty(cb, 'checked', {
				configurable: true,
				get: function () { return protoDesc.get.call(this); },
				set: function (v) {
					tracked = !!v;
					protoDesc.set.call(this, v);
				},
			});
			cb.addEventListener('change', function () {
				if (tracked === cb.checked) return;
				tracked = cb.checked;
				window.__onChangeFired++;
			});
		})();
	</script>
</body></html>`;

		const frame = createShadowFrame(container, {
			hostDocument: doc,
			inlineWorker: true,
			fetchHtml: async (url) => ({
				html,
				url,
				status: 200,
				headers: { 'content-type': 'text/html' },
			}),
		});

		try {
			await frame.navigate('https://duckduckgo.com/settings');
			await flushMicrotasks(20);

			const hostCb = findHostNodes(
				container,
				(n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'toggle',
			)[0];
			assert.ok(hostCb, 'expected host checkbox');

			hostCb.checked = true;
			hostCb.dispatchEvent({
				type: 'change',
				target: hostCb,
				bubbles: true,
				cancelable: false,
				stopPropagation() {},
				preventDefault() {},
				composedPath: () => [hostCb, container.shadowRoot],
			});

			await new Promise((r) => setTimeout(r, 40));

			const state = JSON.parse(
				String(
					await frame.eval(
						'JSON.stringify({ fired: window.__onChangeFired, checked: document.getElementById("toggle").checked, hasAttr: document.getElementById("toggle").hasAttribute("checked") })',
					),
				),
			);
			assert.equal(state.fired, 1);
			assert.equal(state.checked, true);
			assert.equal(
				state.hasAttr,
				false,
				'host checked sync must not mutate defaultChecked content attribute',
			);
		} finally {
			frame.dispose();
		}
	});

	it('keeps document.all falsy (not IE), supports string setTimeout/setInterval, renders SERP d.js results, and navigates on result click', async () => {
		const doc = createFakeHostDocument();
		const container = doc.createElement('div');
		doc.body.appendChild(container);
		const navs = [];
		const errors = [];

		const serpHtml = `<!doctype html>
<html>
<head><title>test at DuckDuckGo</title></head>
<body>
	<nav id="duckbar">
		<a href="/?q=test&ia=web">All</a>
		<a href="/?q=test&ia=images&iax=images">Images</a>
	</nav>
	<div id="links"></div>
	<script>
		window.__ddgCheck = {
			isIE: !!document.all,
			allType: typeof document.all,
			hasAllProp: 'all' in document,
			timerRan: false,
		};
		window.d = {
			x: {
				reset: function () {
					window.__ddgCheck.timerRan = true;
				},
			},
		};
		// DuckDuckGo SERP invokes setTimeout("d.x.reset()", 50) on legacy branches
		setTimeout('d.x.reset()', 5);
		// Verify null/undefined timer callbacks do not throw
		setTimeout(null, 5);
		window.ddg_spice_jsonp = function (payload) {
			var wrap = document.getElementById('links');
			for (var i = 0; i < payload.results.length; i++) {
				var item = payload.results[i];
				var art = document.createElement('article');
				var a = document.createElement('a');
				a.setAttribute('data-testid', 'result-title-a');
				a.setAttribute('href', item.u);
				a.textContent = item.t;
				art.appendChild(a);
				wrap.appendChild(art);
			}
			window.__ddgCheck.vqd = payload.vqd;
		};
		var s = document.createElement('script');
		s.src = 'https://links.duckduckgo.com/d.js?q=test&vqd=4-1234567890';
		document.head.appendChild(s);
	</script>
</body>
</html>`;

		const dJsPayload = `ddg_spice_jsonp({
			vqd: "4-1234567890",
			results: [
				{ t: "Example Result One", u: "https://example.org/one" },
				{ t: "Example Result Two", u: "https://example.net/two" }
			]
		});`;

		const frame = createShadowFrame(container, {
			hostDocument: doc,
			inlineWorker: true,
			fetchHtml: async (url) => ({
				html: serpHtml,
				url,
				status: 200,
				headers: { 'content-type': 'text/html; charset=utf-8' },
			}),
			fetchResource: async (url) => {
				if (url.startsWith('https://links.duckduckgo.com/d.js')) {
					return dJsPayload;
				}
				return null;
			},
			onError: (err) => errors.push(String(err)),
			onNavigate: (url, info) => navs.push({ url, info }),
		});

		try {
			await frame.navigate('https://duckduckgo.com/?q=test');
			await new Promise((r) => setTimeout(r, 80));

			assert.deepEqual(errors, [], 'SERP boot must not emit uncaught errors');

			const check = JSON.parse(
				String(await frame.eval('JSON.stringify(window.__ddgCheck)')),
			);
			assert.equal(check.isIE, false, '!!document.all must be false');
			assert.equal(check.allType, 'undefined');
			assert.equal(check.hasAllProp, true);
			assert.equal(
				check.timerRan,
				true,
				'setTimeout("d.x.reset()", 5) must evaluate string code in realm',
			);
			assert.equal(check.vqd, '4-1234567890');

			const resultLinks = findHostNodes(
				container,
				(n) =>
					n.tagName === 'A' &&
					n.getAttribute('data-testid') === 'result-title-a',
			);
			assert.equal(resultLinks.length, 2);

			resultLinks[0].dispatchEvent({
				type: 'click',
				target: resultLinks[0],
				button: 0,
				bubbles: true,
				cancelable: true,
				stopPropagation() {},
				preventDefault() {},
				composedPath: () => [resultLinks[0], container.shadowRoot],
			});
			await new Promise((r) => setTimeout(r, 40));

			assert.equal(navs.length, 1);
			assert.equal(navs[0].url, 'https://example.org/one');
		} finally {
			frame.dispose();
		}
	});

	it('submits html.duckduckgo.com POST search and Next pagination forms with urlencoded body', async () => {
		const doc = createFakeHostDocument();
		const container = doc.createElement('div');
		doc.body.appendChild(container);
		const navs = [];

		const htmlDdg = `<!doctype html>
<html><body>
	<form id="search_form" action="/html/" method="post">
		<input type="text" name="q" value="test" />
		<input type="hidden" name="kl" value="us-en" />
	</form>
	<div class="nav-link">
		<form action="/html/" method="post">
			<input type="hidden" name="q" value="test" />
			<input type="hidden" name="s" value="10" />
			<input type="hidden" name="vqd" value="4-999" />
			<input type="submit" value="Next" />
		</form>
	</div>
</body></html>`;

		const frame = createShadowFrame(container, {
			hostDocument: doc,
			inlineWorker: true,
			fetchHtml: async (url) => ({
				html: htmlDdg,
				url,
				status: 200,
				headers: { 'content-type': 'text/html' },
			}),
			onNavigate: (url, info) => navs.push({ url, info }),
		});

		try {
			await frame.navigate('https://html.duckduckgo.com/html/?q=test');
			await flushMicrotasks(20);

			const qInput = findHostNodes(
				container,
				(n) => n.tagName === 'INPUT' && n.getAttribute('name') === 'q',
			)[0];
			const nextBtn = findHostNodes(
				container,
				(n) => n.tagName === 'INPUT' && n.getAttribute('value') === 'Next',
			)[0];
			assert.ok(qInput && nextBtn);

			qInput.value = 'rust lang';
			qInput.dispatchEvent({
				type: 'input',
				target: qInput,
				bubbles: true,
				cancelable: false,
				stopPropagation() {},
				preventDefault() {},
				composedPath: () => [qInput, container.shadowRoot],
			});
			qInput.dispatchEvent({
				type: 'keydown',
				target: qInput,
				key: 'Enter',
				code: 'Enter',
				keyCode: 13,
				which: 13,
				bubbles: true,
				cancelable: true,
				stopPropagation() {},
				preventDefault() {},
				composedPath: () => [qInput, container.shadowRoot],
			});
			await new Promise((r) => setTimeout(r, 40));

			assert.equal(navs.length, 1);
			assert.equal(navs[0].url, 'https://html.duckduckgo.com/html/');
			assert.equal(navs[0].info?.method, 'POST');
			assert.equal(navs[0].info?.body, 'q=rust+lang&kl=us-en');

			nextBtn.dispatchEvent({
				type: 'click',
				target: nextBtn,
				button: 0,
				bubbles: true,
				cancelable: true,
				stopPropagation() {},
				preventDefault() {},
				composedPath: () => [nextBtn, container.shadowRoot],
			});
			await new Promise((r) => setTimeout(r, 40));

			assert.equal(navs.length, 2);
			assert.equal(navs[1].info?.method, 'POST');
			assert.equal(navs[1].info?.body, 'q=test&s=10&vqd=4-999');
		} finally {
			frame.dispose();
		}
	});

	it('skips legacy .eot and .svg @font-face fallbacks in ScopedCSS and ViewportHost so OTS errors and 2.6MB SVG font fetches never occur', async () => {
		const ddgCss = `
			@font-face {
				font-family: "DuckSansProduct";
				src: url("/static-assets/font/DuckSansProduct-Bold.eot");
				src: url("/static-assets/font/DuckSansProduct-Bold.eot?#iefix") format("embedded-opentype"),
					url("/static-assets/font/DuckSansProduct-Bold.woff2") format("woff2"),
					url("/static-assets/font/DuckSansProduct-Bold.woff") format("woff"),
					url("/static-assets/font/DuckSansProduct-Bold.ttf") format("truetype"),
					url("/static-assets/font/DuckSansProduct-Bold.svg#DuckSansProduct-Bold") format("svg");
				font-weight: 700;
			}
			body { font-family: "DuckSansProduct", sans-serif; }
		`;

		const resolvedUrls = [];
		const scoped = scopeCSS(ddgCss, {
			instanceId: 'ddg1',
			baseUrl: 'https://duckduckgo.com/',
			hoistFontFaces: true,
			shadowRootMode: true,
			resolveFontUrl: (raw, base) => {
				const abs = new URL(raw, base).href;
				resolvedUrls.push(abs);
				return abs;
			},
		});

		assert.deepEqual(resolvedUrls, [
			'https://duckduckgo.com/static-assets/font/DuckSansProduct-Bold.woff2',
		]);
		assert.ok(scoped.fontFacesCss.includes('DuckSansProduct-Bold.woff2'));
		assert.equal(scoped.fontFacesCss.includes('.eot'), false);
		assert.equal(scoped.fontFacesCss.includes('.svg'), false);

		// Verify ViewportHost does not fetch .eot or .svg font URLs and does not hoist them to hostDoc.head.
		const doc = createFakeHostDocument();
		const container = doc.createElement('div');
		doc.body.appendChild(container);
		const fetchedAssets = [];
		const frame = createShadowFrame(container, {
			hostDocument: doc,
			inlineWorker: true,
			fetchHtml: async (url) => ({
				html: `<!doctype html><html><head><style>${ddgCss}</style></head><body>Hi</body></html>`,
				url,
				status: 200,
				headers: { 'content-type': 'text/html' },
			}),
			fetchBinaryResource: async (url) => {
				fetchedAssets.push(url);
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'font/woff2' },
					body: new Uint8Array([0x77, 0x4f, 0x46, 0x32]),
				};
			},
		});

		try {
			await frame.navigate('https://duckduckgo.com/');
			await new Promise((r) => setTimeout(r, 80));

			assert.ok(
				!fetchedAssets.some((u) => /\.eot(?:[?#]|$)|\.svg(?:[?#]|$)/i.test(u)),
				`must not fetch .eot or .svg fonts, got ${JSON.stringify(fetchedAssets)}`,
			);
			const headCss = doc.head.childNodes.map((n) => n.textContent).join('\n');
			assert.equal(headCss.includes('embedded-opentype'), false);
			assert.equal(headCss.includes('format("svg")'), false);
		} finally {
			frame.dispose();
		}
	});
});
