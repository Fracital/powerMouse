import assert from 'node:assert/strict';
import test from 'node:test';
import { createShadowFrame, WorkerPool } from '../../dist/vdom.mjs';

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
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v));
			},
			classList: {
				add(...names) {
					const cur = new Set(
						(attrs.get('class') ?? '').split(/\s+/).filter(Boolean),
					);
					for (const n of names) cur.add(n);
					attrs.set('class', Array.from(cur).join(' '));
				},
				contains(name) {
					return (attrs.get('class') ?? '')
						.split(/\s+/)
						.filter(Boolean)
						.includes(name);
				},
			},
			setAttribute(k, v) {
				attrs.set(String(k), String(v));
				if (String(k).toLowerCase() === 'style') {
					this.style.cssText = String(v);
				}
			},
			getAttribute(k) {
				return attrs.has(String(k)) ? attrs.get(String(k)) : null;
			},
			removeAttribute(k) {
				attrs.delete(String(k));
				if (String(k).toLowerCase() === 'style') {
					this.style.cssText = '';
				}
			},
			appendChild(child) {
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
				const idx = this.childNodes.indexOf(ref);
				if (idx === -1) {
					throw new Error('NotFoundError: ref not found in parent');
				}
				if (child.parentNode) {
					const oldIdx = child.parentNode.childNodes.indexOf(child);
					if (oldIdx !== -1) child.parentNode.childNodes.splice(oldIdx, 1);
				}
				child.parentNode = this;
				this.childNodes.splice(idx, 0, child);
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
			attachShadow() {
				const sr = makeNode(11, '#shadow-root');
				sr.host = this;
				this.__shadowRoot = sr;
				return sr;
			},
			getBoundingClientRect() {
				return {
					left: 0,
					top: 0,
					right: 300,
					bottom: 250,
					width: 300,
					height: 250,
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
	};
	return doc;
}

function collectElements(root, out = []) {
	if (!root) return out;
	if (root.nodeType === 1) out.push(root);
	if (root.__shadowRoot) collectElements(root.__shadowRoot, out);
	for (const child of root.childNodes || []) {
		collectElements(child, out);
	}
	return out;
}

test('GPT friendly iframe contentDocument.open()/write()/close() mounts visible child ShadowRoot, scopes style, paints DOM, and runs inline script', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	hostDoc.body.appendChild(container);
	const pool = new WorkerPool({ maxActiveWorkers: 8 });

	const shadow = createShadowFrame(container, {
		hostDocument: hostDoc,
		pool,
		isolation: 'ad',
		url: 'https://fracit.al/slot',
		resolveUrl: (url) => url,
	});

	try {
		shadow.loadHTML(`<!doctype html>
			<html>
				<body>
					<div id="left-rail-2">
						<iframe id="google_ads_iframe_0" width="300" height="600"></iframe>
					</div>
					<script>
						const iframe = document.getElementById('google_ads_iframe_0');
						const doc = iframe.contentDocument;
						doc.open();
						doc.write('<html><head><style>.ad-box{color:red}</style></head><body><div class="ad-box"><a href="https://advertiser.example/click"><img src="https://cdn.example/banner.png"></a></div><script>window.__creativeRan = true; document.body.setAttribute("data-painted", "yes");<\\/script></body></html>');
						doc.close();
					</script>
				</body>
			</html>`);

		await new Promise((r) => setTimeout(r, 60));

		assert.equal(
			shadow.childFrames.size,
			1,
			'friendly iframe should mount after document.open/write/close',
		);
		const [child] = Array.from(shadow.childFrames.values());
		const childEls = collectElements(child.viewport.shadowRoot);

		const styleEl = childEls.find(
			(el) => el.tagName === 'STYLE' && el.textContent.includes('.ad-box'),
		);
		assert.ok(
			styleEl,
			'expected scoped <style> from <head> in child ShadowRoot',
		);
		assert.match(
			styleEl.textContent,
			/color\s*:\s*red/i,
			'expected .ad-box style rule to be preserved in child ShadowRoot',
		);

		const anchorEl = childEls.find((el) => el.tagName === 'A');
		assert.ok(anchorEl, 'expected <a> creative link in child ShadowRoot');
		assert.equal(
			anchorEl.getAttribute('href'),
			'https://advertiser.example/click',
		);

		const imgEl = childEls.find((el) => el.tagName === 'IMG');
		assert.ok(imgEl, 'expected <img> creative banner in child ShadowRoot');
		assert.equal(imgEl.getAttribute('src'), 'https://cdn.example/banner.png');

		const paintedBody = childEls.find(
			(el) => el.getAttribute('data-painted') === 'yes',
		);
		assert.ok(
			paintedBody,
			'expected inline <script> inside friendly iframe creative to execute and mutate DOM',
		);

		assert.equal(
			pool.getStats().spawnedWorkerCount,
			1,
			'friendly iframe under ad slot should share the parent ad slot worker',
		);
	} finally {
		shadow.dispose();
		pool.dispose();
	}
});

test('Friendly iframe direct body mutation + close() fallback and write() without close() both paint child ShadowRoot', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	hostDoc.body.appendChild(container);
	const pool = new WorkerPool({ maxActiveWorkers: 8 });

	const shadow = createShadowFrame(container, {
		hostDocument: hostDoc,
		pool,
		isolation: 'ad',
		url: 'https://fracit.al/slot-fallbacks',
	});

	try {
		shadow.loadHTML(`<!doctype html>
			<html>
				<body>
					<iframe id="direct-body-frame"></iframe>
					<iframe id="no-close-frame"></iframe>
					<script>
						const f1 = document.getElementById('direct-body-frame');
						const d1 = f1.contentDocument;
						d1.open();
						d1.body.innerHTML = '<div class="direct-ad">Direct Body Creative</div>';
						d1.close();

						const f2 = document.getElementById('no-close-frame');
						const d2 = f2.contentDocument;
						d2.write('<section class="no-close-ad">Microtask Flushed Creative</section>');

						const f3 = document.createElement('iframe');
						f3.id = 'newly-connected-frame';
						document.body.appendChild(f3);
						const d3 = f3.contentDocument;
						d3.open();
						d3.write('<html><body><p class="newly-connected">Written Immediately After Append</p></body></html>');
						d3.close();
					</script>
				</body>
			</html>`);

		await new Promise((r) => setTimeout(r, 80));

		assert.equal(
			shadow.childFrames.size,
			3,
			'all three friendly iframe patterns should mount child ShadowRoots',
		);

		const texts = Array.from(shadow.childFrames.values()).map(
			(c) => c.viewport.shadowRoot.textContent,
		);
		assert.ok(
			texts.some((t) => t.includes('Direct Body Creative')),
			`expected direct body + close() creative to paint, got ${JSON.stringify(texts)}`,
		);
		assert.ok(
			texts.some((t) => t.includes('Microtask Flushed Creative')),
			`expected write() without close() creative to paint, got ${JSON.stringify(texts)}`,
		);
		assert.ok(
			texts.some((t) => t.includes('Written Immediately After Append')),
			`expected newly-connected write() creative to paint, got ${JSON.stringify(texts)}`,
		);
		assert.equal(
			pool.getStats().spawnedWorkerCount,
			1,
			'all three friendly iframes under ad slot should share the single ad slot worker',
		);
	} finally {
		shadow.dispose();
		pool.dispose();
	}
});

test('Worker pooling under isolation="ad": 15 blank tracking iframes spawn 0 extra workers and 3 active child iframes share the ad slot worker', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	hostDoc.body.appendChild(container);

	let factoryCalls = 0;
	const pool = new WorkerPool({
		maxActiveWorkers: 16,
		workerFactory: (siteKey) => {
			factoryCalls += 1;
			const listeners = new Set();
			return {
				siteKey,
				postMessage() {},
				addEventListener(type, fn) {
					if (type === 'message') listeners.add(fn);
				},
				removeEventListener(type, fn) {
					if (type === 'message') listeners.delete(fn);
				},
				terminate() {
					listeners.clear();
				},
			};
		},
	});

	const shadow = createShadowFrame(container, {
		hostDocument: hostDoc,
		pool,
		isolation: 'ad',
		url: 'https://fracit.al/ad-pool-test',
		fetchHtml: async (url) => ({
			url,
			html: '<!doctype html><html><body><span class="remote-ad">SafeFrame Banner</span></body></html>',
		}),
	});

	try {
		shadow.loadHTML(`<!doctype html>
			<html>
				<body>
					<div id="ad-root"></div>
					<script>
						const root = document.getElementById('ad-root');
						// 15 blank 0x0 tracking/ID5/Sodar/USP locator iframes
						for (let i = 0; i < 15; i++) {
							const f = document.createElement('iframe');
							f.id = 'tracker_' + i;
							f.style.width = '0px';
							f.style.height = '0px';
							if (i % 3 === 1) f.setAttribute('src', 'about:blank');
							if (i % 3 === 2) f.setAttribute('src', '');
							root.appendChild(f);
						}

						// Active child 1: srcdoc creative
						const active1 = document.createElement('iframe');
						active1.id = 'active_srcdoc';
						active1.setAttribute('srcdoc', '<html><body><div class="a1">Srcdoc Ad</div></body></html>');
						root.appendChild(active1);

						// Active child 2: remote SafeFrame URL
						const active2 = document.createElement('iframe');
						active2.id = 'active_remote';
						active2.setAttribute('src', 'https://tpc.googlesyndication.com/safeframe/1-0-40/html/container.html');
						root.appendChild(active2);

						// Active child 3: GPT-style blank iframe promoted via document.write/close
						const active3 = document.createElement('iframe');
						active3.id = 'active_gpt_friendly';
						root.appendChild(active3);
						active3.contentDocument.open();
						active3.contentDocument.write('<html><body><div class="a3">GPT Friendly Ad</div></body></html>');
						active3.contentDocument.close();
					</script>
				</body>
			</html>`);

		await new Promise((r) => setTimeout(r, 80));

		const stats = pool.getStats();
		assert.equal(
			factoryCalls,
			1,
			`expected exactly 1 worker spawned for ad slot + 15 blank + 3 active child iframes, got ${factoryCalls}`,
		);
		assert.equal(
			stats.spawnedWorkerCount,
			1,
			'WorkerPool.spawnedWorkerCount must stay at 1',
		);
		assert.equal(
			stats.activeWorkers,
			1,
			'WorkerPool.activeWorkers must stay at 1',
		);
		assert.equal(
			shadow.childFrames.size,
			3,
			'only the 3 active child iframes should be mounted; 15 blank tracking iframes stay deferred',
		);

		const childValues = Array.from(shadow.childFrames.values());
		const childWorkerIds = new Set(childValues.map((c) => c.handle.workerId));
		assert.equal(
			childWorkerIds.size,
			1,
			'all 3 active child iframes must share the same workerId as the parent ad slot',
		);

		const rendered = childValues.map((c) => c.viewport.shadowRoot.textContent);
		assert.ok(
			rendered.some((t) => t.includes('Srcdoc Ad')),
			`expected srcdoc child to render, got ${JSON.stringify(rendered)}`,
		);
		assert.ok(
			rendered.some((t) => t.includes('SafeFrame Banner')),
			`expected remote SafeFrame child to render, got ${JSON.stringify(rendered)}`,
		);
		assert.ok(
			rendered.some((t) => t.includes('GPT Friendly Ad')),
			`expected GPT friendly child to render, got ${JSON.stringify(rendered)}`,
		);
	} finally {
		shadow.dispose();
		assert.equal(
			pool.activeWorkerCount,
			0,
			'disposing parent ad slot must terminate the shared worker',
		);
		pool.dispose();
	}
});

test('Non-ad isolation="site" keeps normal child iframe mounting and supports friendly iframe document.write', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	hostDoc.body.appendChild(container);
	const pool = new WorkerPool({ maxActiveWorkers: 8 });

	const shadow = createShadowFrame(container, {
		hostDocument: hostDoc,
		pool,
		isolation: 'site',
		url: 'https://example.com/page',
	});

	try {
		shadow.loadHTML(`<!doctype html>
			<html>
				<body>
					<iframe id="blank-site-frame"></iframe>
					<iframe id="written-site-frame"></iframe>
					<script>
						const wf = document.getElementById('written-site-frame');
						wf.contentDocument.open();
						wf.contentDocument.write('<html><body><p>Normal Site Friendly Frame</p></body></html>');
						wf.contentDocument.close();
					</script>
				</body>
			</html>`);

		await new Promise((r) => setTimeout(r, 60));

		assert.equal(
			shadow.childFrames.size,
			2,
			'site isolation should still eagerly mount blank child iframes without regression',
		);
		const texts = Array.from(shadow.childFrames.values()).map(
			(c) => c.viewport.shadowRoot.textContent,
		);
		assert.ok(
			texts.some((t) => t.includes('Normal Site Friendly Frame')),
			`expected site friendly iframe to paint, got ${JSON.stringify(texts)}`,
		);
	} finally {
		shadow.dispose();
		pool.dispose();
	}
});
