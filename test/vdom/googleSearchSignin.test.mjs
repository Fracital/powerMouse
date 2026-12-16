import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createShadowFrame } from '../../dist/vdom.mjs';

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

	const docState = {
		activeElement: null,
	};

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

	function findShadowRoot(node) {
		let cur = node;
		while (cur) {
			if (cur.nodeType === 11) return cur;
			cur = cur.parentNode;
		}
		return null;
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
		head: makeNode(1, 'head'),
		body: makeNode(1, 'body'),
		findByTag,
	};
	return hostDoc;
}

const flush = (ms = 25) => new Promise((r) => setTimeout(r, ms));

describe('Google Search Box, SERP, and Accounts Sign-in in ShadowFrame', () => {
	test('autofocus replays after RENDER_GATE unblocks and pill click focus() focuses real textarea', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		let releaseCss = null;
		const frame = createShadowFrame(host, {
			url: 'https://www.google.com/',
			hostDocument: doc,
			inProcess: true,
			fetchResource: async (url) => {
				if (url.endsWith('.css')) {
					return new Promise((resolve) => {
						releaseCss = () => resolve('.gLFyf { width: 400px; }');
					});
				}
				return '';
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><head>
				<link rel="stylesheet" href="https://www.google.com/xjs/style.css">
				</head><body>
				<form action="/search" method="GET">
					<div class="RNNXgb" id="pill">
						<textarea name="q" id="searchQ" autofocus></textarea>
					</div>
				</form>
				<script>
					document.getElementById('pill').addEventListener('click', () => {
						document.getElementById('searchQ').focus();
					});
				</script>
				</body></html>`,
				'https://www.google.com/',
			);
			await flush(20);

			const textareas = doc.findByTag(host.shadowRoot, 'textarea');
			assert.equal(textareas.length, 1);
			const qEl = textareas[0];
			// While stylesheet blocks render gate, focus must be deferred until unblocked.
			assert.equal(qEl.focusCalls, 0);

			assert.ok(releaseCss, 'blocking stylesheet should have been requested');
			releaseCss();
			await flush(30);

			assert.ok(
				qEl.focusCalls >= 1,
				'autofocus should replay on textarea after render gate unblocks',
			);
			assert.equal(host.shadowRoot.activeElement, qEl);

			// Clicking the search pill outside the textarea triggers guest JS textarea.focus()
			const prevFocusCalls = qEl.focusCalls;
			qEl.blur();
			assert.equal(host.shadowRoot.activeElement, null);
			const divs = doc.findByTag(host.shadowRoot, 'div');
			const pill = divs.find((d) => d.getAttribute('id') === 'pill');
			assert.ok(pill);
			host.shadowRoot.dispatchHostEvent('click', {
				type: 'click',
				target: pill,
				bubbles: true,
				cancelable: true,
			});
			await flush(20);
			assert.ok(qEl.focusCalls > prevFocusCalls);
			assert.equal(host.shadowRoot.activeElement, qEl);
		} finally {
			frame.dispose();
		}
	});

	test('typing syncs value and selectionStart without SET_ATTR echo-back, and programmatic .value syncs to host', async () => {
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
				<form action="/search" method="GET">
					<input name="q" id="searchIn" type="text" value="" />
				</form>
				</body></html>`,
				'https://www.google.com/',
			);
			await flush(20);

			const inputs = doc.findByTag(host.shadowRoot, 'input');
			assert.equal(inputs.length, 1);
			const inp = inputs[0];
			inp.setAttrCalls.length = 0;

			// Simulate real user typing into <input name="q">
			inp.value = 'webassembly';
			inp.selectionStart = 11;
			inp.selectionEnd = 11;
			host.shadowRoot.dispatchHostEvent('input', {
				type: 'input',
				target: inp,
				bubbles: true,
				cancelable: true,
			});
			await flush(20);

			// Must NOT echo SET_ATTR('value', ...) back to host on input events
			const valueAttrEchoes = inp.setAttrCalls.filter(([k]) => k === 'value');
			assert.equal(valueAttrEchoes.length, 0);

			const guestRead = JSON.parse(
				await frame.eval(`JSON.stringify((() => {
				const el = document.getElementById('searchIn');
				return { value: el.value, selStart: el.selectionStart, selEnd: el.selectionEnd };
			})())`),
			);
			assert.deepEqual(guestRead, {
				value: 'webassembly',
				selStart: 11,
				selEnd: 11,
			});

			// Programmatic value update from guest JS (e.g. clicking an autocomplete item)
			await frame.eval(
				`document.getElementById('searchIn').value = 'webassembly rust';`,
			);
			await flush(20);
			assert.equal(inp.value, 'webassembly rust');

			// Pressing Enter submits the form to /search?q=webassembly+rust
			host.shadowRoot.dispatchHostEvent('keydown', {
				type: 'keydown',
				target: inp,
				key: 'Enter',
				code: 'Enter',
				keyCode: 13,
				which: 13,
				bubbles: true,
				cancelable: true,
			});
			await flush(20);
			assert.equal(navigations.length, 1);
			assert.equal(
				navigations[0].url,
				'https://www.google.com/search?q=webassembly+rust',
			);
		} finally {
			frame.dispose();
		}
	});

	test('Google Sign-in redirect finalUrl, cookies, BridgeRequest baseURI, relative iframe, and Next submit', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const fetchedBinary = [];
		const fetchedHtml = [];
		const cookieEvents = [];
		const finalSigninUrl =
			'https://accounts.google.com/v3/signin/identifier?continue=https://accounts.google.com/&flowName=GlifWebSignIn&dsh=S123:456';

		const frame = createShadowFrame(host, {
			url: 'about:blank',
			hostDocument: doc,
			inProcess: true,
			onCookieChange: (cookie, rawCookie) => {
				cookieEvents.push({ cookie, rawCookie });
			},
			fetchHtml: async (url) => {
				fetchedHtml.push(url);
				if (url === 'https://accounts.google.com/') {
					return {
						url: finalSigninUrl,
						cookies: 'GAPS=test_session',
						html: `<!doctype html><html><head>
							<base href="https://accounts.google.com/v3/signin/">
							<title>Sign in - Google Accounts</title>
						</head><body>
							<input id="identifierId" name="identifier" type="email" autofocus />
							<div id="identifierNext"><button id="nextBtn" type="button">Next</button></div>
							<div id="status"></div>
							<iframe id="bgFrame" src="/_/bscframe"></iframe>
							<script>
								document.getElementById('nextBtn').addEventListener('click', async () => {
									const email = document.getElementById('identifierId').value;
									document.cookie = 'TESTCOOKIESENABLED=1; path=/; domain=.google.com';
									const req = new Request('/v3/signin/_/AccountsSignInUi/data/batchexecute?rpcids=UEkKwb&source-path=' + encodeURIComponent(location.pathname), {
										method: 'POST',
										headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
										body: 'email=' + encodeURIComponent(email),
									});
									const res = await fetch(req);
									document.getElementById('status').textContent = (await res.text()) + '|' + req.url;
								});
							</script>
						</body></html>`,
					};
				}
				if (url === 'https://accounts.google.com/_/bscframe') {
					return {
						url,
						html: '<!doctype html><html><body>bscframe ok</body></html>',
					};
				}
				return { url, html: '<!doctype html><html><body>ok</body></html>' };
			},
			fetchBinaryResource: async (url, init) => {
				const bodyStr =
					init?.body instanceof Uint8Array
						? new TextDecoder().decode(init.body)
						: String(init?.body ?? '');
				fetchedBinary.push({ url, method: init?.method, body: bodyStr });
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'text/plain' },
					body: new TextEncoder().encode('OK_NEXT'),
				};
			},
		});

		try {
			await frame.navigate('https://accounts.google.com/');
			await flush(40);

			// 1. Redirect finalUrl propagated to ShadowFrame and worker location.href
			assert.equal(frame.url, finalSigninUrl);
			const locState = JSON.parse(
				await frame.eval(
					`JSON.stringify({ href: location.href, pathname: location.pathname, cookie: document.cookie })`,
				),
			);
			assert.equal(locState.href, finalSigninUrl);
			assert.equal(locState.pathname, '/v3/signin/identifier');
			assert.ok(locState.cookie.includes('GAPS=test_session'));

			// 2. Relative <iframe src="/_/bscframe"> resolved against parent URL and fetched
			assert.ok(
				fetchedHtml.includes('https://accounts.google.com/_/bscframe'),
				`expected /_/bscframe to resolve and fetch, got: ${JSON.stringify(fetchedHtml)}`,
			);

			// 3. Type email into autofocused input and click Next
			const emailInput = doc
				.findByTag(host.shadowRoot, 'input')
				.find((el) => el.getAttribute('name') === 'identifier');
			const nextBtn = doc
				.findByTag(host.shadowRoot, 'button')
				.find((el) => el.getAttribute('id') === 'nextBtn');
			assert.ok(emailInput && nextBtn);
			assert.equal(host.shadowRoot.activeElement, emailInput);

			emailInput.value = 'alice@example.com';
			host.shadowRoot.dispatchHostEvent('input', {
				type: 'input',
				target: emailInput,
				bubbles: true,
				cancelable: true,
			});
			await flush(15);

			host.shadowRoot.dispatchHostEvent('click', {
				type: 'click',
				target: nextBtn,
				bubbles: true,
				cancelable: true,
			});
			await flush(40);

			// 4. BridgeRequest resolved '/v3/signin/...' against accounts.google.com (never host origin)
			assert.equal(fetchedBinary.length, 1);
			assert.equal(
				fetchedBinary[0].url,
				'https://accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute?rpcids=UEkKwb&source-path=%2Fv3%2Fsignin%2Fidentifier',
			);
			assert.equal(fetchedBinary[0].body, 'email=alice%40example.com');

			// 5. rawCookie preserved full Set-Cookie attributes in onCookieChange
			assert.ok(
				cookieEvents.some(
					(e) =>
						e.rawCookie === 'TESTCOOKIESENABLED=1; path=/; domain=.google.com',
				),
			);

			const statusText = await frame.eval(
				`document.getElementById('status').textContent`,
			);
			assert.ok(
				statusText.startsWith(
					'OK_NEXT|https://accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute',
				),
			);
		} finally {
			frame.dispose();
		}
	});
});
