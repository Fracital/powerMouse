import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}stomp-vdom-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const vdom = await import(pathToFileURL(bundlePath).href);

const {
	MUTATION_OP,
	EVENT_PHASE,
	LayoutGeometryCache,
	MutationRing,
	ScopedStyleEngine,
	ViewportHost,
	VirtualCustomEvent,
	VirtualDocument,
	VirtualEvent,
	VirtualMutationObserver,
	WorkerPool,
	bridgeDocumentToRing,
	buildHostResetCSS,
	computeSpecificity,
	createVirtualPage,
	decodeMutationBatch,
	parseHTMLDocument,
	remapRootSelector,
	scopeCSS,
} = vdom;

function createMockHostEnvironment() {
	const makeStyle = () => {
		const props = new Map();
		return {
			props,
			setProperty(k, v) {
				props.set(k, v);
			},
			removeProperty(k) {
				props.delete(k);
			},
		};
	};

	const makeNode = (nodeType, tagName = '') => {
		const attrs = new Map();
		const children = [];
		const node = {
			nodeType,
			tagName: tagName.toUpperCase(),
			className: '',
			textContent: '',
			parentNode: null,
			children,
			style: makeStyle(),
			attrs,
			value: '',
			setAttribute(k, v) {
				attrs.set(k, String(v));
			},
			removeAttribute(k) {
				attrs.delete(k);
			},
			getAttribute(k) {
				return attrs.has(k) ? attrs.get(k) : null;
			},
			appendChild(child) {
				if (child.parentNode) {
					const idx = child.parentNode.children.indexOf(child);
					if (idx >= 0) child.parentNode.children.splice(idx, 1);
				}
				child.parentNode = node;
				children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				const idx = children.indexOf(ref);
				if (idx < 0) return node.appendChild(child);
				child.parentNode = node;
				children.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = children.indexOf(child);
				if (idx >= 0) {
					children.splice(idx, 1);
					child.parentNode = null;
				}
				return child;
			},
			get firstChild() {
				return children[0] ?? null;
			},
			getBoundingClientRect() {
				return { x: 10, y: 20, width: 120, height: 40 };
			},
			scrollTop: 0,
			scrollLeft: 0,
		};
		return node;
	};

	const hostDocument = {
		createElement(tag) {
			return makeNode(1, tag);
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			return n;
		},
	};

	const listeners = new Map();
	let attachedMode = null;
	const shadowChildren = [];
	const shadowRoot = {
		mode: 'closed',
		adoptedStyleSheets: [],
		children: shadowChildren,
		appendChild(child) {
			child.parentNode = shadowRoot;
			shadowChildren.push(child);
			return child;
		},
		removeChild(child) {
			const idx = shadowChildren.indexOf(child);
			if (idx >= 0) {
				shadowChildren.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		},
		get firstChild() {
			return shadowChildren[0] ?? null;
		},
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type).add(fn);
		},
		removeEventListener(type, fn) {
			listeners.get(type)?.delete(fn);
		},
		dispatchMockEvent(type, ev) {
			const set = listeners.get(type);
			if (!set) return;
			for (const fn of set) fn(ev);
		},
		getListenerCount() {
			let total = 0;
			for (const set of listeners.values()) total += set.size;
			return total;
		},
	};

	const hostElement = {
		ownerDocument: hostDocument,
		attachShadow(init) {
			attachedMode = init.mode;
			return shadowRoot;
		},
	};

	return {
		hostDocument,
		hostElement,
		shadowRoot,
		getAttachedMode: () => attachedMode,
	};
}

describe('SelectorEngine', () => {
	test('matches tag, *, #id, .class, all attribute operators, and comma lists', () => {
		const doc = parseHTMLDocument(`
			<div id="app" class="shell dark">
				<a id="home" class="nav-link active" href="https://example.com/home.html" lang="en-US" data-tags="alpha beta gamma" data-role="PRIMARY">Home</a>
				<a id="docs" class="nav-link" href="/docs/guide.pdf" lang="en" data-tags="beta delta">Docs</a>
				<span data-empty=""></span>
			</div>
		`);

		assert.equal(doc.querySelector('#app')?.localName, 'div');
		assert.equal(doc.querySelector('div#app.shell.dark')?.id, 'app');
		assert.equal(doc.querySelectorAll('*').length >= 6, true);
		assert.equal(doc.querySelector('[data-tags]')?.id, 'home');
		assert.equal(doc.querySelector('[lang="en"]')?.id, 'docs');
		assert.equal(doc.querySelector('[data-tags~="gamma"]')?.id, 'home');
		assert.equal(doc.querySelectorAll('[lang|="en"]').length, 2);
		assert.equal(doc.querySelector('[href^="https://"]')?.id, 'home');
		assert.equal(doc.querySelector('[href$=".pdf"]')?.id, 'docs');
		assert.equal(doc.querySelector('[href*="example.com"]')?.id, 'home');
		assert.equal(doc.querySelector('[data-role="primary" i]')?.id, 'home');
		assert.equal(doc.querySelector('[data-role="primary"]'), null);
		assert.equal(doc.querySelectorAll('#home, #docs').length, 2);
	});

	test('matches combinators (descendant, >, +, ~) and structural/logical pseudo-classes', () => {
		const doc = parseHTMLDocument(`
			<section id="wrap">
				<ul class="list">
					<li class="item first">One</li>
					<li class="item mid">Two</li>
					<li class="item mid">Three</li>
					<li class="item last"></li>
				</ul>
				<p id="solo-wrap"><em id="only">Solo</em></p>
			</section>
		`);

		assert.equal(doc.querySelector(':root')?.localName, 'html');
		assert.equal(
			doc.querySelector('#wrap > .list > li:first-child')?.textContent,
			'One',
		);
		assert.equal(
			doc.querySelector('#wrap .list li:last-child')?.matches(':empty'),
			true,
		);
		assert.equal(doc.querySelector('#only')?.matches(':only-child'), true);
		assert.equal(doc.querySelector('.first + li')?.textContent, 'Two');
		assert.equal(doc.querySelectorAll('.first ~ li').length, 3);
		assert.deepEqual(
			doc
				.querySelectorAll('.list > li:nth-child(odd)')
				.map((e) => e.textContent),
			['One', 'Three'],
		);
		assert.deepEqual(
			doc
				.querySelectorAll('.list > li:nth-child(2n)')
				.map((e) => e.textContent),
			['Two', ''],
		);
		assert.equal(doc.querySelectorAll('.list > li:not(.mid)').length, 2);
		assert.equal(doc.querySelectorAll(':is(.first, .last)').length, 2);
		assert.equal(doc.querySelectorAll(':where(#wrap, #only)').length, 2);

		// Specificity rules: :where() is 0,0,0; :is()/:not() take max argument specificity.
		assert.deepEqual(computeSpecificity(':where(#app .item)'), [0, 0, 0]);
		assert.deepEqual(computeSpecificity(':is(div, #app.shell)'), [1, 1, 0]);
		assert.deepEqual(computeSpecificity('ul > li.item:not(#x)'), [1, 1, 2]);
	});

	test('matches :has() with descendant, >, +, ~ relative selectors, :not(:has()), and specificity', () => {
		const doc = parseHTMLDocument(`
			<div id="outer" class="wrap">
				<section id="card-with-img" class="card">
					<header class="head"><span class="icon">!</span></header>
					<div class="body"><img class="hero" alt="x"></div>
				</section>
				<section id="card-plain" class="card">
					<p class="text">Plain</p>
				</section>
				<section id="card-badge" class="card">
					<span class="badge">New</span>
				</section>
				<ul id="sib-list">
					<li id="s1" class="a">One</li>
					<li id="s2" class="b"><em class="deep">Two</em></li>
					<li id="s3" class="c">Three</li>
				</ul>
			</div>
		`);

		// Descendant :has()
		assert.deepEqual(
			doc.querySelectorAll('.card:has(img)').map((e) => e.id),
			['card-with-img'],
		);
		assert.deepEqual(
			doc.querySelectorAll('.card:has(.icon)').map((e) => e.id),
			['card-with-img'],
		);
		// Implicit descendant must not walk above the candidate element.
		assert.equal(doc.querySelector('#card-plain:has(.wrap .text)'), null);
		assert.equal(doc.querySelector('#card-plain:has(section .text)'), null);
		assert.equal(doc.querySelector('#card-with-img:has(.body img)')?.id, 'card-with-img');

		// Leading child combinator :has(> ...)
		assert.deepEqual(
			doc.querySelectorAll('.card:has(> .badge)').map((e) => e.id),
			['card-badge'],
		);
		assert.equal(doc.querySelector('.card:has(> .icon)'), null);
		assert.deepEqual(
			doc.querySelectorAll('.card:has(> .head .icon)').map((e) => e.id),
			['card-with-img'],
		);
		assert.deepEqual(
			doc.querySelectorAll('.card:has(> .head > .icon)').map((e) => e.id),
			['card-with-img'],
		);
		assert.deepEqual(
			doc.querySelectorAll('.card:has(> .head + .body)').map((e) => e.id),
			['card-with-img'],
		);

		// Leading next-sibling combinator :has(+ ...)
		assert.deepEqual(
			doc.querySelectorAll('#sib-list > li:has(+ .b)').map((e) => e.id),
			['s1'],
		);
		assert.equal(doc.querySelector('#s1:has(+ .c)'), null);
		assert.deepEqual(
			doc.querySelectorAll('#sib-list > li:has(+ .b .deep)').map((e) => e.id),
			['s1'],
		);

		// Leading subsequent-sibling combinator :has(~ ...)
		assert.deepEqual(
			doc.querySelectorAll('#sib-list > li:has(~ .c)').map((e) => e.id),
			['s1', 's2'],
		);
		assert.equal(doc.querySelector('#s3:has(~ .c)'), null);
		assert.deepEqual(
			doc.querySelectorAll('#sib-list > li:has(~ .b .deep)').map((e) => e.id),
			['s1'],
		);

		// :not(:has(...))
		assert.deepEqual(
			doc.querySelectorAll('.card:not(:has(.badge))').map((e) => e.id),
			['card-with-img', 'card-plain'],
		);
		assert.deepEqual(
			doc.querySelectorAll('.card:not(:has(> .badge, img))').map((e) => e.id),
			['card-plain'],
		);

		// Specificity excludes synthetic leading :scope anchor.
		assert.deepEqual(computeSpecificity(':has(.badge)'), [0, 1, 0]);
		assert.deepEqual(computeSpecificity(':has(> #x)'), [1, 0, 0]);
		assert.deepEqual(computeSpecificity(':has(+ li)'), [0, 0, 1]);
		assert.deepEqual(computeSpecificity('.card:has(> .a, #b)'), [1, 1, 0]);

		// Nesting depth cap throws SyntaxError.
		const deep = `${':has('.repeat(40)}div${')'.repeat(40)}`;
		assert.throws(() => doc.querySelector(deep), SyntaxError);
	});

	test('handles valid attribute selectors and rejects unclosed brackets', () => {
		const doc = parseHTMLDocument(
			'<a id="toggle" data-bs-toggle="collapse" href="#panel">Toggle</a>',
		);
		assert.equal(
			doc.querySelector('a[data-bs-toggle="collapse"]')?.id,
			'toggle',
		);
		assert.throws(
			() => doc.querySelector('a[data-bs-toggle="collapse"'),
			SyntaxError,
		);
	});
});

describe('VirtualDOM', () => {
	test('HTML parse/serialize, classList, dataset, and inline style work end-to-end', () => {
		const doc = new VirtualDocument({ url: 'https://app.test/page' });
		doc.parseHTML(
			'<!doctype html><html><head><title>Demo &amp; Co</title></head><body><div id="box" class="a b" data-user-id="42" style="color: red; font-size: 14px;">Hello &lt;world&gt;<!--note--><br></div></body></html>',
		);

		assert.equal(doc.title, 'Demo & Co');
		const box = doc.getElementById('box');
		assert.ok(box);
		assert.equal(box.textContent, 'Hello <world>');
		assert.equal(box.dataset.userId, '42');
		box.dataset.themeMode = 'dark';
		assert.equal(box.getAttribute('data-theme-mode'), 'dark');

		box.classList.add('c');
		box.classList.remove('a');
		assert.equal(box.classList.toggle('b'), false);
		assert.equal(box.className, 'c');

		assert.equal(box.style.color, 'red');
		assert.equal(box.style.fontSize, '14px');
		box.style.backgroundColor = 'navy';
		assert.equal(box.style.getPropertyValue('background-color'), 'navy');
		assert.ok(box.getAttribute('style')?.includes('background-color: navy'));

		box.innerHTML = '<span class="hi">Ok</span>';
		assert.equal(box.innerHTML, '<span class="hi">Ok</span>');
		assert.ok(box.outerHTML.startsWith('<div '));
		assert.equal(doc.getElementsByClassName('hi').length, 1);
		assert.equal(doc.getElementsByTagName('span').length, 1);
		doc.dispose();
	});

	test('Event capture, target, bubble, stopPropagation, and preventDefault', () => {
		const doc = parseHTMLDocument(
			'<div id="outer"><button id="btn">Click</button></div>',
		);
		const outer = doc.getElementById('outer');
		const btn = doc.getElementById('btn');
		assert.ok(outer && btn);

		const trace = [];
		doc.addEventListener(
			'click',
			(e) => trace.push(`doc:cap:${e.eventPhase}`),
			true,
		);
		outer.addEventListener(
			'click',
			(e) => trace.push(`outer:cap:${e.eventPhase}`),
			true,
		);
		btn.addEventListener('click', (e) =>
			trace.push(`btn:target:${e.eventPhase}`),
		);
		outer.addEventListener('click', (e) => {
			trace.push(`outer:bub:${e.eventPhase}`);
			e.preventDefault();
			e.stopPropagation();
		});
		doc.addEventListener('click', () => trace.push('doc:bub:should-not-run'));

		const ev = new VirtualCustomEvent('click', {
			bubbles: true,
			cancelable: true,
			detail: { clicks: 1 },
		});
		const notCanceled = btn.dispatchEvent(ev);
		assert.equal(notCanceled, false);
		assert.equal(ev.defaultPrevented, true);
		assert.deepEqual(ev.detail, { clicks: 1 });
		assert.deepEqual(trace, [
			`doc:cap:${EVENT_PHASE.CAPTURING_PHASE}`,
			`outer:cap:${EVENT_PHASE.CAPTURING_PHASE}`,
			`btn:target:${EVENT_PHASE.AT_TARGET}`,
			`outer:bub:${EVENT_PHASE.BUBBLING_PHASE}`,
		]);
		doc.dispose();
	});

	test('MutationObserver observes childList, attributes, characterData, and subtree', async () => {
		const doc = parseHTMLDocument('<div id="root"><p id="p">hi</p></div>');
		const rootEl = doc.getElementById('root');
		const p = doc.getElementById('p');
		assert.ok(rootEl && p);

		const received = [];
		const observer = new VirtualMutationObserver((records) => {
			received.push(...records);
		});
		observer.observe(rootEl, {
			childList: true,
			attributes: true,
			attributeOldValue: true,
			attributeFilter: ['data-state'],
			characterData: true,
			characterDataOldValue: true,
			subtree: true,
		});

		p.setAttribute('data-state', 'open');
		p.setAttribute('data-ignored', 'yes');
		p.firstChild.data = 'updated';
		const span = doc.createElement('span');
		rootEl.appendChild(span);

		await new Promise((resolve) => queueMicrotask(resolve));

		assert.equal(received.length, 3);
		assert.equal(received[0].type, 'attributes');
		assert.equal(received[0].attributeName, 'data-state');
		assert.equal(received[0].oldValue, null);
		assert.equal(received[1].type, 'characterData');
		assert.equal(received[1].oldValue, 'hi');
		assert.equal(received[2].type, 'childList');
		assert.equal(received[2].addedNodes[0], span);

		observer.disconnect();
		doc.dispose();
	});

	test('two VirtualDocuments are 100% separated and reject cross-document node access', () => {
		const docA = parseHTMLDocument(
			'<div id="shared">A</div>',
			'https://a.test/',
		);
		const docB = parseHTMLDocument(
			'<div id="shared">B</div>',
			'https://b.test/',
		);

		const nodeA = docA.getElementById('shared');
		const nodeB = docB.getElementById('shared');
		assert.ok(nodeA && nodeB);
		assert.notEqual(nodeA, nodeB);
		assert.equal(nodeA.ownerDocument, docA);
		assert.equal(nodeB.ownerDocument, docB);
		assert.equal(nodeA.textContent, 'A');
		assert.equal(nodeB.textContent, 'B');

		// Cross-document DOM attachment must throw.
		assert.throws(
			() => docA.body.appendChild(nodeB),
			/Cross-document node access denied/,
		);
		assert.throws(
			() => docB.body.insertBefore(nodeA, null),
			/Cross-document node access denied/,
		);

		// Disposing docA must not affect docB.
		docA.dispose();
		assert.equal(docA.isDisposed, true);
		assert.equal(docB.isDisposed, false);
		assert.equal(docB.getElementById('shared')?.textContent, 'B');
		docB.dispose();
	});
});

describe('ScopedCSS', () => {
	test('remaps :root/html/body, namespaces @keyframes and @font-face, and rewrites url()', () => {
		assert.equal(
			remapRootSelector(
				':root, html.dark > body#app, .my-html, [data-body="1"]',
			),
			'.vdom-html, div:where(.vdom-html).dark > div:where(.vdom-body)#app, .my-html, [data-body="1"]',
		);

		const rawCss = `
			@import url("/theme.css");
			:root { --accent: #ff0088; }
			html { font-size: 16px; }
			body { background: url("/img/bg.png"); font-family: "BrandFont", sans-serif; }
			@font-face { font-family: "BrandFont"; src: url("./fonts/brand.woff2"); }
			@keyframes pulse { from { opacity: 0; } to { opacity: 1; } }
			.badge { animation: pulse 2s ease infinite; background-image: url("data:image/png;base64,AA=="); }
		`;

		const vp1 = scopeCSS(rawCss, {
			instanceId: 'vp1',
			baseUrl: 'https://site.test/app/index.html',
		});
		const vp2 = scopeCSS(rawCss, {
			instanceId: 'vp2',
			baseUrl: 'https://other.test/index.html',
		});

		assert.deepEqual(vp1.imports, ['https://site.test/theme.css']);
		assert.ok(vp1.css.includes('.vdom-html { --accent: #ff0088; }'));
		assert.ok(
			vp1.css.includes(
				'div:where(.vdom-html) { font-size: 16px; --vdom-rem: 16px; }',
			),
		);
		assert.ok(vp1.css.includes('url("https://site.test/img/bg.png")'));
		assert.ok(
			vp1.css.includes('url("https://site.test/app/fonts/brand.woff2")'),
		);
		assert.ok(vp1.css.includes('@keyframes vdom-vp1-pulse'));
		assert.ok(vp1.css.includes('animation: vdom-vp1-pulse 2s ease infinite'));
		assert.ok(vp1.css.includes('font-family: "vdom-vp1-BrandFont"'));
		assert.ok(vp1.css.includes('url("data:image/png;base64,AA==")'));

		// Sibling viewport uses its own isolated namespace and never collides.
		assert.ok(vp2.css.includes('@keyframes vdom-vp2-pulse'));
		assert.ok(vp2.css.includes('font-family: "vdom-vp2-BrandFont"'));
		assert.equal(vp1.css.includes('vdom-vp2'), false);
		assert.equal(vp2.css.includes('vdom-vp1'), false);

		const reset = buildHostResetCSS();
		assert.ok(reset.includes('contain: layout style paint'));
		assert.ok(reset.includes('isolation: isolate'));
		assert.ok(reset.includes('all: initial'));
	});

	test('computes matched rules, specificity, inheritance, @media, and var() without sibling bleed', () => {
		const docA = parseHTMLDocument(
			'<div id="card" class="card"><span id="label" style="padding: 4px;">Hi</span></div>',
		);
		const docB = parseHTMLDocument(
			'<div id="card" class="card"><span id="label">Other</span></div>',
		);

		const stylesA = new ScopedStyleEngine('vpA', {
			width: 1024,
			colorScheme: 'dark',
		});
		const stylesB = new ScopedStyleEngine('vpB', {
			width: 480,
			colorScheme: 'light',
		});

		stylesA.addStylesheet(`
			:root { --brand: #123456; }
			.card { color: var(--brand); font-size: 18px; }
			span { color: green; }
			#label { color: blue; }
			@media (min-width: 800px) and (prefers-color-scheme: dark) {
				.card { background-color: black; }
			}
		`);
		stylesB.addStylesheet(`
			.card { color: orange; }
		`);

		const cardA = docA.getElementById('card');
		const labelA = docA.getElementById('label');
		const cardB = docB.getElementById('card');
		assert.ok(cardA && labelA && cardB);

		const computedCardA = stylesA.getComputedStyle(cardA);
		const computedLabelA = stylesA.getComputedStyle(labelA);
		const computedCardB = stylesB.getComputedStyle(cardB);

		assert.equal(computedCardA.getPropertyValue('color'), '#123456');
		assert.equal(computedCardA.getPropertyValue('background-color'), 'black');
		assert.equal(computedLabelA.getPropertyValue('color'), 'blue');
		assert.equal(computedLabelA.getPropertyValue('font-size'), '18px');
		assert.equal(computedLabelA.getPropertyValue('padding'), '4px');

		// Sibling viewport has zero bleed from stylesA.
		assert.equal(computedCardB.getPropertyValue('color'), 'orange');
		assert.equal(computedCardB.getPropertyValue('background-color'), '');
		assert.equal(stylesA.getMatchedRules(labelA).length, 2);

		docA.dispose();
		docB.dispose();
	});
});

describe('MutationRing and LayoutGeometryCache', () => {
	const sampleCommands = [
		{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
		{ op: MUTATION_OP.CREATE_TEXT, nodeId: 2, text: 'hello world' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'id', value: 'hero' },
		{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 1, name: 'data-old' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		{ op: MUTATION_OP.INSERT_BEFORE, parentId: 1, childId: 2, refId: 0 },
		{ op: MUTATION_OP.SET_TEXT, nodeId: 2, text: 'updated text' },
		{ op: MUTATION_OP.SET_STYLE, nodeId: 1, name: 'color', value: 'red' },
		{ op: MUTATION_OP.SET_SHEET, sheetId: 1, cssText: 'body { color: red; }' },
		{ op: MUTATION_OP.REMOVE, parentId: 1, childId: 2 },
	];

	test('SharedArrayBuffer + Atomics ring buffer round-trips all opcodes and wrap-around', () => {
		const producer = new MutationRing({
			capacityBytes: 1024,
			useSharedArrayBuffer: true,
		});
		assert.equal(producer.mode, 'sab');
		assert.ok(producer.sharedBuffer instanceof SharedArrayBuffer);

		const consumer = new MutationRing({ sharedBuffer: producer.sharedBuffer });

		// Push and drain multiple cycles to exercise ring buffer wrap-around.
		for (let round = 0; round < 6; round++) {
			for (const cmd of sampleCommands) {
				assert.equal(producer.push(cmd), true);
			}
			const drained = consumer.drain();
			assert.deepEqual(drained, sampleCommands);
		}
		assert.equal(producer.droppedCount, 0);
	});

	test('Transferable ArrayBuffer fallback round-trips all opcodes cleanly', () => {
		const ring = new MutationRing({ useSharedArrayBuffer: false });
		assert.equal(ring.mode, 'transfer');
		assert.equal(ring.sharedBuffer, null);

		for (const cmd of sampleCommands) {
			assert.equal(ring.push(cmd), true);
		}

		const buf = ring.flushTransferable();
		assert.ok(buf instanceof ArrayBuffer);
		assert.equal(ring.flushTransferable(), null);

		const decoded = decodeMutationBatch(buf);
		assert.deepEqual(decoded, sampleCommands);
	});

	test('LayoutGeometryCache stores and reads node geometry across SAB and ArrayBuffer', () => {
		const sabCache = new LayoutGeometryCache({
			maxNodes: 128,
			useSharedArrayBuffer: true,
		});
		assert.equal(sabCache.isShared, true);
		const reader = new LayoutGeometryCache({ buffer: sabCache.buffer });
		sabCache.writeGeometry(5, {
			x: 12,
			y: 24,
			width: 300,
			height: 150,
			scrollTop: 10,
			scrollLeft: 2,
		});
		assert.deepEqual(reader.readGeometry(5), {
			x: 12,
			y: 24,
			width: 300,
			height: 150,
			scrollTop: 10,
			scrollLeft: 2,
		});
		assert.equal(reader.readGeometry(99), null);

		const fallbackCache = new LayoutGeometryCache({
			maxNodes: 64,
			useSharedArrayBuffer: false,
		});
		assert.equal(fallbackCache.isShared, false);
		fallbackCache.writeGeometry(1, {
			x: 1,
			y: 2,
			width: 3,
			height: 4,
			scrollTop: 0,
			scrollLeft: 0,
		});
		assert.equal(fallbackCache.readGeometry(1)?.width, 3);
	});
});

describe('ViewportHost', () => {
	test('mounts closed ShadowRoot, flushes RAF mutations, forwards events, and disposes cleanly', () => {
		const env = createMockHostEnvironment();
		const vdoc = new VirtualDocument({ url: 'https://viewport.test/' });
		const ring = new MutationRing({ useSharedArrayBuffer: false });
		const geomCache = new LayoutGeometryCache({
			maxNodes: 64,
			useSharedArrayBuffer: false,
		});
		vdoc.setGeometryReader((id) => geomCache.readGeometry(id));
		const unbridge = bridgeDocumentToRing(vdoc, ring);

		const scheduledFrames = new Map();
		let nextFrameId = 1;
		const forwarded = [];

		const host = new ViewportHost(env.hostElement, {
			instanceId: 'vp-main',
			baseUrl: 'https://viewport.test/',
			hostDocument: env.hostDocument,
			virtualDocument: vdoc,
			geometryCache: geomCache,
			onEvent: (ev) => forwarded.push(ev),
			scheduleFrame: (cb) => {
				const id = nextFrameId++;
				scheduledFrames.set(id, cb);
				return id;
			},
			cancelFrame: (id) => scheduledFrames.delete(id),
		});

		assert.equal(env.getAttachedMode(), 'closed');

		// Build DOM inside VirtualDocument -> streams into MutationRing.
		const btn = vdoc.createElement('button');
		btn.id = 'go';
		btn.textContent = 'Go';
		vdoc.appendChild(btn);
		ring.push({
			op: MUTATION_OP.SET_SHEET,
			sheetId: 1,
			cssText: 'body { color: teal; }',
		});

		host.enqueueFromRing(ring);
		assert.equal(scheduledFrames.size, 1);

		// Fire the scheduled animation frame.
		for (const cb of scheduledFrames.values()) cb();
		scheduledFrames.clear();

		assert.ok(
			host.appliedStyleSheetTexts.some((s) =>
				s.includes('div:where(.vdom-body) { color: teal; }'),
			),
		);
		assert.equal(btn.getBoundingClientRect().width, 120);

		// Forward user click from closed shadow root back to virtual document.
		let virtualClickReceived = false;
		btn.addEventListener('click', () => {
			virtualClickReceived = true;
		});
		const mountedContainer = env.shadowRoot.children[0];
		const mountedRoot = mountedContainer.children[0];
		const mountedBtn = mountedRoot.children[0];
		env.shadowRoot.dispatchMockEvent('click', {
			target: mountedBtn,
			bubbles: true,
			cancelable: true,
			clientX: 15,
			clientY: 25,
		});

		assert.equal(forwarded.length, 1);
		assert.equal(forwarded[0].nodeId, btn.nodeId);
		assert.equal(virtualClickReceived, true);

		// Dispose tears down listeners, sheets, and nodes completely.
		host.dispose();
		unbridge();
		assert.equal(host.isDisposed, true);
		assert.equal(env.shadowRoot.getListenerCount(), 0);
		assert.equal(env.shadowRoot.children.length, 0);
		assert.equal(host.mountedNodeCount, 0);
		vdoc.dispose();
	});
});

describe('WorkerPool', () => {
	test('spawns zero idle workers, enforces maxActiveWorkers, freezes background tabs, and disposes cleanly', async () => {
		const created = [];
		const terminated = [];
		const transitions = [];

		const pool = new WorkerPool({
			maxActiveWorkers: 2,
			freezeAfterMs: 40,
			workerFactory: (siteKey) => {
				const messages = [];
				const w = {
					siteKey,
					messages,
					postMessage(msg) {
						messages.push(msg);
					},
					terminate() {
						terminated.push(siteKey);
					},
				};
				created.push(w);
				return w;
			},
			onStateChange: (tabId, prev, next) =>
				transitions.push(`${tabId}:${prev}->${next}`),
		});

		// Zero workers spawned before acquire().
		assert.equal(pool.activeWorkerCount, 0);
		assert.equal(created.length, 0);

		const t1 = pool.acquire('tab-1', 'https://a.test');
		const t2 = pool.acquire('tab-2', 'https://a.test'); // shares SiteInstance with t1
		const t3 = pool.acquire('tab-3', 'https://b.test');

		assert.equal(t1.workerId, t2.workerId);
		assert.notEqual(t1.workerId, t3.workerId);
		assert.equal(pool.activeWorkerCount, 2);

		// Move tab-3 to background and let it auto-freeze after freezeAfterMs.
		t3.background();
		assert.equal(t3.state, 'BACKGROUND');
		await new Promise((resolve) => setTimeout(resolve, 75));
		assert.equal(t3.state, 'FROZEN');
		assert.equal(pool.activeWorkerCount, 1);
		assert.equal(terminated.includes('https://b.test'), true);

		// Messages posted while FROZEN are queued and delivered on activate().
		assert.equal(t3.postMessage({ cmd: 'ping' }), false);
		t3.activate();
		assert.equal(t3.state, 'ACTIVE');
		assert.equal(pool.activeWorkerCount, 2);
		const lastCreated = created[created.length - 1];
		assert.deepEqual(lastCreated.messages, [{ cmd: 'ping' }]);

		// Acquiring a 3rd site while all slots are ACTIVE multiplexes without exceeding maxActiveWorkers.
		const t4 = pool.acquire('tab-4', 'https://c.test');
		assert.equal(pool.activeWorkerCount, 2);
		assert.ok(t4.workerId !== null);

		const stats = pool.getStats();
		assert.equal(stats.maxActiveWorkers, 2);
		assert.equal(stats.totalTabs, 4);

		pool.dispose();
		assert.equal(pool.isDisposed, true);
		assert.equal(pool.activeWorkerCount, 0);
		assert.equal(t1.state, 'DISPOSED');
		assert.ok(transitions.includes('tab-3:BACKGROUND->FROZEN'));
	});
});

describe('OfflineBrowser', () => {
	test('createVirtualPage fetches HTML, external CSS, and @import, computes styles, and disposes cleanly', async () => {
		const resources = new Map([
			[
				'https://demo.test/index.html',
				`<!doctype html>
				<html>
					<head>
						<title>Offline Demo</title>
						<link rel="stylesheet" href="/styles/main.css">
						<style>.tag { font-weight: bold; }</style>
					</head>
					<body>
						<main id="content">
							<h1 class="title">Welcome</h1>
							<span class="tag">v4</span>
						</main>
					</body>
				</html>`,
			],
			[
				'https://demo.test/styles/main.css',
				`@import url("./tokens.css");
				.title { color: var(--fg); font-size: 32px; }`,
			],
			['https://demo.test/styles/tokens.css', `:root { --fg: #222222; }`],
		]);

		const requestedUrls = [];
		const mockFetch = async (url) => {
			requestedUrls.push(url);
			const body = resources.get(url);
			if (!body) return { ok: false, status: 404, text: async () => '' };
			return { ok: true, status: 200, text: async () => body };
		};

		const page = await createVirtualPage('https://demo.test/index.html', {
			fetch: mockFetch,
		});

		assert.equal(page.origin, 'https://demo.test');
		assert.equal(page.document.title, 'Offline Demo');
		assert.deepEqual(requestedUrls, [
			'https://demo.test/index.html',
			'https://demo.test/styles/main.css',
			'https://demo.test/styles/tokens.css',
		]);

		const h1 = page.querySelector('#content > h1.title');
		const tag = page.querySelector('.tag');
		assert.ok(h1 && tag);
		assert.equal(h1.textContent, 'Welcome');
		assert.equal(
			page.getComputedStyle(h1).getPropertyValue('color'),
			'#222222',
		);
		assert.equal(
			page.getComputedStyle(h1).getPropertyValue('font-size'),
			'32px',
		);
		assert.equal(
			page.getComputedStyle(tag).getPropertyValue('font-weight'),
			'bold',
		);

		let dispatched = false;
		h1.addEventListener('custom-ping', () => {
			dispatched = true;
		});
		page.dispatchEvent(h1, new VirtualEvent('custom-ping', { bubbles: true }));
		assert.equal(dispatched, true);

		// Cross-page isolation check.
		const otherPage = await createVirtualPage('https://other.test/', {
			html: '<div id="x">Other</div>',
		});
		const otherEl = otherPage.getElementById('x');
		assert.ok(otherEl);
		assert.throws(
			() => page.getComputedStyle(otherEl),
			/Cross-document style lookup denied/,
		);

		page.dispose();
		otherPage.dispose();
		assert.equal(page.isDisposed, true);
		assert.throws(() => page.querySelector('h1'), /has been disposed/);
	});
});
