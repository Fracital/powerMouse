import assert from 'node:assert/strict';
import test from 'node:test';
import { createShadowFrame } from '../../dist/vdom.mjs';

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

test('Worker mode detects initial YouTube and standard web ad slots, deduplicates nested renderers, and flushes DOM before AD_SLOT', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	hostDoc.body.appendChild(container);

	const slots = [];
	const nodePresentAtCallback = [];
	const shadow = createShadowFrame(container, {
		hostDocument: hostDoc,
		url: 'https://www.youtube.com/results?search_query=cat',
		onAdSlot: (slot) => {
			slots.push(slot);
			nodePresentAtCallback.push(Boolean(shadow.viewport.getNode(slot.nodeId)));
		},
	});

	try {
		assert.equal(
			shadow.element,
			container,
			'ShadowFrame.element getter should expose container for Frame parity',
		);

		shadow.loadHTML(`<!doctype html>
			<html>
				<body>
					<div id="results">
						<ytd-ad-slot-renderer id="yt-top-ad">
							<ytd-in-feed-ad-layout-renderer>
								<ytd-promoted-sparkles-web-renderer>
									<span>Meet your new neighbor. Sponsored · Xfinity</span>
								</ytd-promoted-sparkles-web-renderer>
							</ytd-in-feed-ad-layout-renderer>
						</ytd-ad-slot-renderer>
						<ins class="adsbygoogle" data-ad-slot="123456"></ins>
						<div id="google_ads_iframe_0"></div>
						<div data-google-query-id="abc123"></div>
					</div>
				</body>
			</html>`);

		await new Promise((r) => setTimeout(r, 40));

		assert.equal(
			slots.length,
			4,
			`expected 4 deduplicated slots (1 nested YouTube + 3 standard), got ${JSON.stringify(slots)}`,
		);
		assert.equal(slots[0].selector, 'ytd-ad-slot-renderer');
		assert.equal(slots[0].id, 'yt-top-ad');
		assert.deepEqual(
			nodePresentAtCallback,
			[true, true, true, true],
			'every AD_SLOT must arrive after its node exists in ViewportHost',
		);

		// Replacing the YouTube ad slot mounts inline and collapses the original node
		const ytSlot = slots[0];
		const overlay = shadow.viewport.mountHostOverlay(
			`shadow-slot-${ytSlot.nodeId}`,
			{
				replaceNodeId: ytSlot.nodeId,
				rect: { width: 300, height: 250 },
			},
		);
		assert.ok(overlay, 'expected inline host overlay to mount');
		const ytHostNode = shadow.viewport.getNode(ytSlot.nodeId);
		assert.ok(ytHostNode, 'original node stays anchored in ViewportHost');
		assert.equal(
			ytHostNode.style.getPropertyValue('display'),
			'none',
			'original YouTube ad slot node should be collapsed with display: none',
		);
		assert.equal(
			overlay.element.parentNode,
			ytHostNode.parentNode,
			'replacement host overlay should be mounted inline beside original slot',
		);

		// Collapsing an unmounted slot hides its original node so no broken grey box stays visible
		const gptSlot = slots[2];
		assert.equal(shadow.viewport.collapseNode(gptSlot.nodeId), true);
		const gptNode = shadow.viewport.getNode(gptSlot.nodeId);
		assert.equal(gptNode.style.getPropertyValue('display'), 'none');

		// Mounting with a detached/unknown replaceNodeId returns null instead of a floating overlay
		const missing = shadow.viewport.mountHostOverlay('missing-slot', {
			replaceNodeId: 999999,
			rect: { width: 300, height: 250 },
		});
		assert.equal(missing, null);
	} finally {
		shadow.dispose();
	}
});

test('Worker mode detects SPA-injected YouTube ad slots after initial load and keeps collapsed nodes hidden across style mutations', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	hostDoc.body.appendChild(container);

	const slots = [];
	const nodePresentAtCallback = [];
	const shadow = createShadowFrame(container, {
		hostDocument: hostDoc,
		url: 'https://www.youtube.com/results?search_query=music',
		onAdSlot: (slot) => {
			slots.push(slot);
			nodePresentAtCallback.push(Boolean(shadow.viewport.getNode(slot.nodeId)));
		},
	});

	try {
		shadow.loadHTML(`<!doctype html>
			<html>
				<body>
					<div id="feed"></div>
					<script>
						setTimeout(() => {
							const feed = document.getElementById('feed');
							const ad = document.createElement('ytd-ad-slot-renderer');
							ad.id = 'spa-yt-ad';
							ad.innerHTML = '<ad-slot-renderer>Sponsored</ad-slot-renderer>';
							feed.appendChild(ad);
						}, 10);
					</script>
				</body>
			</html>`);

		await new Promise((r) => setTimeout(r, 80));

		assert.equal(
			slots.length,
			1,
			`expected 1 SPA-injected YouTube slot, got ${JSON.stringify(slots)}`,
		);
		assert.equal(slots[0].selector, 'ytd-ad-slot-renderer');
		assert.equal(slots[0].id, 'spa-yt-ad');
		assert.equal(
			nodePresentAtCallback[0],
			true,
			'SPA-injected AD_SLOT must arrive after mutations flush to ViewportHost',
		);

		const slotId = `shadow-slot-${slots[0].nodeId}`;
		const overlay = shadow.viewport.mountHostOverlay(slotId, {
			replaceNodeId: slots[0].nodeId,
			rect: { width: 728, height: 90 },
		});
		assert.ok(overlay, 'expected SPA slot replacement overlay to mount inline');

		// Even if the guest script later mutates inline style on the collapsed ad element,
		// ViewportHost must keep display: none so the broken grey box never reappears.
		await shadow.eval(
			`document.getElementById('spa-yt-ad').setAttribute('style', 'display: block; background: grey;');`,
		);
		await new Promise((r) => setTimeout(r, 30));

		const spaNode = shadow.viewport.getNode(slots[0].nodeId);
		assert.equal(
			spaNode.style.getPropertyValue('display'),
			'none',
			'collapsed ad slot must stay display: none even after guest style mutation',
		);
	} finally {
		shadow.dispose();
	}
});
