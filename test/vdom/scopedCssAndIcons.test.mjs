import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}scoped-css-icons-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const cssBundlePath = `${outDir}scoped-css-only-bundle.mjs`;
await esbuild.build({
	entryPoints: [`${root}src/vdom/ScopedCSS.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: cssBundlePath,
	logLevel: 'silent',
});
const { evaluateMediaQuery } = await import(pathToFileURL(cssBundlePath).href);

const vdom = await import(pathToFileURL(bundlePath).href);
const {
	MUTATION_OP,
	ScopedStyleEngine,
	ViewportHost,
	VirtualDocument,
	buildHostResetCSS,
	remapRootSelector,
	rewriteCssUrls,
	scopeCSS,
	setScopedCssWasmEnabled,
} = vdom;

function createMockHostEnvironment() {
	const createElementNSCalls = [];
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

	const makeNode = (nodeType, tagName = '', namespaceURI = null) => {
		const attrs = new Map();
		const nsAttrs = [];
		const children = [];
		const node = {
			nodeType,
			tagName: namespaceURI ? tagName : tagName.toUpperCase(),
			localName: tagName.toLowerCase(),
			namespaceURI,
			className: '',
			textContent: '',
			parentNode: null,
			children,
			childNodes: children,
			attrs,
			nsAttrs,
			style: makeStyle(),
			get firstChild() {
				return children[0] ?? null;
			},
			setAttribute(k, v) {
				attrs.set(k, String(v));
			},
			setAttributeNS(ns, qname, v) {
				nsAttrs.push({ ns, qname, value: String(v) });
				attrs.set(qname, String(v));
			},
			removeAttribute(k) {
				attrs.delete(k);
			},
			removeAttributeNS(ns, localName) {
				for (let i = nsAttrs.length - 1; i >= 0; i--) {
					if (
						nsAttrs[i].ns === ns &&
						(nsAttrs[i].qname === localName ||
							nsAttrs[i].qname.endsWith(`:${localName}`))
					) {
						nsAttrs.splice(i, 1);
					}
				}
			},
			getAttribute(k) {
				return attrs.has(k) ? attrs.get(k) : null;
			},
			hasAttribute(k) {
				return attrs.has(k);
			},
			appendChild(child) {
				if (child.nodeType === 11) {
					const items = child.children.slice();
					child.children.length = 0;
					for (const item of items) {
						node.appendChild(item);
					}
					return child;
				}
				if (child.parentNode && child.parentNode !== node) {
					child.parentNode.removeChild(child);
				}
				const idx = children.indexOf(child);
				if (idx !== -1) children.splice(idx, 1);
				child.parentNode = node;
				children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				const idx = children.indexOf(ref);
				if (idx === -1) return node.appendChild(child);
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = node;
				children.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = children.indexOf(child);
				if (idx !== -1) {
					children.splice(idx, 1);
					child.parentNode = null;
				}
				return child;
			},
		};
		return node;
	};

	const head = makeNode(1, 'head');
	const listeners = new Map();
	const shadowChildren = [];
	const shadowRoot = {
		mode: 'closed',
		children: shadowChildren,
		get firstChild() {
			return shadowChildren[0] ?? null;
		},
		appendChild(child) {
			child.parentNode = shadowRoot;
			shadowChildren.push(child);
			return child;
		},
		removeChild(child) {
			const idx = shadowChildren.indexOf(child);
			if (idx !== -1) {
				shadowChildren.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		},
		addEventListener(type, fn, opts) {
			const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push({ fn, capture });
		},
		removeEventListener(type, fn) {
			const list = listeners.get(type);
			if (!list) return;
			const idx = list.findIndex((item) => item.fn === fn);
			if (idx !== -1) list.splice(idx, 1);
		},
		dispatch(type, ev) {
			const list = listeners.get(type) ?? [];
			for (const entry of list) {
				entry.fn(ev);
			}
		},
	};

	const hostDoc = {
		head,
		createElementNSCalls,
		createElement(tag) {
			return makeNode(1, tag);
		},
		createElementNS(ns, tag) {
			createElementNSCalls.push({ ns, tag });
			return makeNode(1, tag, ns);
		},
		createTextNode(text) {
			const n = makeNode(3, '#text');
			n.textContent = text;
			return n;
		},
		createDocumentFragment() {
			return makeNode(11, '#fragment');
		},
	};

	const hostEl = {
		ownerDocument: hostDoc,
		attachShadow() {
			return shadowRoot;
		},
	};

	return { hostDoc, hostEl, shadowRoot, head, listeners, createElementNSCalls };
}

describe('ScopedCSS font hoisting, URL rewriting, and selector remapping', () => {
	test('extracts @font-face into fontFacesCss and rewrites font-family and font shorthand', () => {
		const rawCss = `
			@font-face {
				font-family: "Segoe MDL2 Assets";
				src: url("/fonts/segmdl2.woff2") format("woff2"), url("/fonts/segmdl2.woff") format("woff");
			}
			.icon { font-family: "Segoe MDL2 Assets", sans-serif; }
			.icon-short { font: 16px/1 "Segoe MDL2 Assets", sans-serif; }
		`;

		const hoisted = scopeCSS(rawCss, {
			instanceId: 'tab1',
			baseUrl: 'https://www.bing.com/',
			hoistFontFaces: true,
		});

		assert.equal(hoisted.css.includes('@font-face'), false);
		assert.ok(hoisted.fontFacesCss.includes('@font-face'));
		assert.ok(
			hoisted.fontFacesCss.includes(
				'font-family: "vdom-tab1-Segoe MDL2 Assets"',
			),
		);
		assert.ok(
			hoisted.fontFacesCss.includes(
				'url("https://www.bing.com/fonts/segmdl2.woff2")',
			),
		);
		assert.ok(
			hoisted.css.includes(
				'font-family: "vdom-tab1-Segoe MDL2 Assets", sans-serif;',
			),
		);
		assert.ok(
			hoisted.css.includes(
				'font: 16px/1 "vdom-tab1-Segoe MDL2 Assets", sans-serif;',
			),
		);
	});

	test('rewriteCssUrls handles Bing unquoted query URLs, custom props, mask-image, and image-set', () => {
		const base = 'https://www.bing.com/';
		const bingUrl =
			'url(/th?id=OHR.Foo_1920x1080.jpg&rf=LaDigue_1920x1080.jpg&pid=hp+1,2%20~v1)';
		const rewritten = rewriteCssUrls(bingUrl, base);
		assert.equal(
			rewritten,
			'url("https://www.bing.com/th?id=OHR.Foo_1920x1080.jpg&rf=LaDigue_1920x1080.jpg&pid=hp+1,2%20~v1")',
		);

		const scoped = scopeCSS(
			`
				:root { --bg: url(/th?id=OHR.Hero_1920x1080.jpg&rf=LaDigue&pid=hp); }
				.mask { mask-image: url(/icons/sprite.svg?v=1&t=2); }
				.hero { background-image: image-set(url(/th?id=a.jpg&rf=1) 1x, "/th?id=b.webp&rf=2" type("image/webp") 2x); }
				.hero2 { background-image: -webkit-image-set('/th?id=c.jpg&pid=hp' 1x, url(/th?id=d.jpg&pid=hp) 2x); }
			`,
			{ instanceId: 'bing', baseUrl: base },
		);

		assert.ok(
			scoped.css.includes(
				'--bg: url("https://www.bing.com/th?id=OHR.Hero_1920x1080.jpg&rf=LaDigue&pid=hp");',
			),
		);
		assert.ok(
			scoped.css.includes(
				'mask-image: url("https://www.bing.com/icons/sprite.svg?v=1&t=2");',
			),
		);
		assert.ok(
			scoped.css.includes('url("https://www.bing.com/th?id=a.jpg&rf=1") 1x'),
		);
		assert.ok(
			scoped.css.includes(
				'"https://www.bing.com/th?id=b.webp&rf=2" type("image/webp") 2x',
			),
		);
		assert.ok(
			scoped.css.includes('"https://www.bing.com/th?id=c.jpg&pid=hp" 1x'),
		);
		assert.ok(
			scoped.css.includes('url("https://www.bing.com/th?id=d.jpg&pid=hp") 2x'),
		);
	});

	test('remaps :root, html, body inside :where(), :is(), :root > body, @layer, and attribute selectors', () => {
		assert.equal(
			remapRootSelector(':where(:root) svg, :is(:root, body) svg'),
			':where(.vdom-html) svg, :is(.vdom-html, div:where(.vdom-body)) svg',
		);
		assert.equal(
			remapRootSelector(':root > body svg[aria-hidden="true"]'),
			'.vdom-html > div:where(.vdom-body) svg[aria-hidden="true"]',
		);
		assert.equal(
			remapRootSelector('html[dir="ltr"] .icon svg, body[data-html="1"] svg'),
			'div:where(.vdom-html)[dir="ltr"] .icon svg, div:where(.vdom-body)[data-html="1"] svg',
		);

		const layered = scopeCSS(
			`
				@layer reset, icons;
				@layer icons {
					:where(:root) svg { width: 16px; height: 16px; }
				}
				@layer {
					html body svg.glyph { width: 20px; }
				}
			`,
			{ instanceId: 'layer1' },
		);
		assert.ok(layered.css.includes('@layer reset, icons;'));
		assert.ok(
			layered.css.includes(
				'@layer icons { :where(.vdom-html) svg { width: 16px; height: 16px; } }',
			),
		);
		assert.ok(
			layered.css.includes(
				'@layer { div:where(.vdom-html) div:where(.vdom-body) svg.glyph { width: 20px; } }',
			),
		);
	});

	test('buildHostResetCSS prevents 0px collapse for full-viewport html/body containers', () => {
		const reset = buildHostResetCSS();
		assert.ok(reset.includes('position: relative'));
		assert.ok(reset.includes('container-type: size'));
		assert.ok(
			reset.includes(
				'.vdom-html[data-vdom-bg-propagated], .vdom-body[data-vdom-bg-propagated] { background: none !important; }',
			),
		);
		assert.ok(
			reset.includes(
				'.vdom-html { display: flow-root; box-sizing: border-box; width: 100%; min-height: 100%; margin: 0; padding: 0; color: CanvasText; }',
			),
		);
		assert.ok(
			reset.includes(
				'.vdom-body { display: block; box-sizing: border-box; width: auto; height: auto; }',
			),
		);
	});
});

describe('ViewportHost font hoisting, CDN base URLs, SVG icons, and event/navigation safety', () => {
	test('hoists @font-face to hostDoc.head, updates on blob resolution, and cleans up on navigation/dispose', async () => {
		const env = createMockHostEnvironment();
		const fetched = [];
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-font',
			baseUrl: 'https://www.bing.com/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async (absUrl) => {
				fetched.push(absUrl);
				return `blob:https://host.test/${fetched.length}`;
			},
		});

		host.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 1,
				cssText:
					'/*@vdom-base:https://r.bing.com/rp/main.css*/' +
					'@font-face { font-family: "BingIcons"; src: url("./icons.woff2") format("woff2"); }' +
					'.bg { background: url("../img/hero.jpg"); font-family: "BingIcons"; }',
			},
		]);
		host.flush();

		// Font face is never left in shadowRoot sheets, and uncached font blobs are
		// omitted from hostDoc.head until their blob: URL resolves (never emitting data:,).
		const shadowCss = host.appliedStyleSheetTexts.join('\n');
		assert.equal(shadowCss.includes('@font-face'), false);
		assert.equal(env.head.children.length, 0);

		// Wait for async blob fetches and flush rescopeSheet.
		await new Promise((r) => setTimeout(r, 15));
		host.flush();

		// Both relative URLs resolved against https://r.bing.com/rp/main.css, NOT https://www.bing.com/.
		assert.ok(fetched.includes('https://r.bing.com/rp/icons.woff2'));
		assert.ok(fetched.includes('https://r.bing.com/img/hero.jpg'));
		assert.equal(env.head.children.length, 1);
		const fontStyleEl = env.head.children[0];
		assert.equal(fontStyleEl.getAttribute('data-stomp-fonts'), 'vp-font');
		assert.ok(fontStyleEl.textContent.includes('@font-face'));
		assert.ok(fontStyleEl.textContent.includes('blob:https://host.test/'));
		assert.equal(fontStyleEl.textContent.includes('data:,'), false);
		assert.ok(
			host.appliedStyleSheetTexts
				.join('\n')
				.includes('blob:https://host.test/'),
		);

		// resetForNavigation clears and removes the host font style element.
		host.resetForNavigation('https://example.com/');
		assert.equal(env.head.children.length, 0);

		// Re-add font sheet and verify dispose removes it too.
		host.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 2,
				cssText:
					'@font-face { font-family: "Icons2"; src: url("data:font/woff2;base64,AA=="); }',
			},
		]);
		host.flush();
		assert.equal(env.head.children.length, 1);
		host.dispose();
		assert.equal(env.head.children.length, 0);
	});

	test('rescopeSheet re-triggers fetchCssAssetBlobs at most once for newly discovered URLs', async () => {
		const env = createMockHostEnvironment();
		let fetchCalls = 0;
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-repass',
			baseUrl: 'https://www.bing.com/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async () => {
				fetchCalls++;
				// Returning null on first pass wouldn't change; return unique blob to verify bounded pass.
				return `blob:https://host.test/asset-${fetchCalls}`;
			},
		});

		host.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 1,
				cssText: '.a { background: url("/a.png"); }',
			},
		]);
		host.flush();
		await new Promise((r) => setTimeout(r, 15));
		host.flush();
		assert.equal(fetchCalls, 1);
		host.dispose();
	});

	test('creates canonical SVG tags via createElementNS and mirrors xlink:href and href on <use> and <image>', async () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-svg',
			baseUrl: 'https://www.bing.com/',
			hostDocument: env.hostDoc,
			loadAssetBlobUrl: async () => 'blob:https://host.test/svg-img',
		});

		const canonicalPairs = [
			['clippath', 'clipPath'],
			['lineargradient', 'linearGradient'],
			['radialgradient', 'radialGradient'],
			['foreignobject', 'foreignObject'],
			['fegaussianblur', 'feGaussianBlur'],
			['fecolormatrix', 'feColorMatrix'],
			['fecomposite', 'feComposite'],
			['fedropshadow', 'feDropShadow'],
			['feflood', 'feFlood'],
			['feimage', 'feImage'],
			['femerge', 'feMerge'],
			['femergenode', 'feMergeNode'],
			['feoffset', 'feOffset'],
			['fecomponenttransfer', 'feComponentTransfer'],
			['fefunca', 'feFuncA'],
			['fefuncr', 'feFuncR'],
			['fefuncg', 'feFuncG'],
			['fefuncb', 'feFuncB'],
			['textpath', 'textPath'],
			['animatemotion', 'animateMotion'],
			['animatetransform', 'animateTransform'],
		];

		const cmds = [
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'svg' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		];
		let nextId = 2;
		for (const [lower] of canonicalPairs) {
			cmds.push({ op: MUTATION_OP.CREATE_EL, nodeId: nextId, tagName: lower });
			cmds.push({ op: MUTATION_OP.APPEND, parentId: 1, childId: nextId });
			nextId++;
		}

		const useId = nextId++;
		const imgId = nextId;
		cmds.push(
			{ op: MUTATION_OP.CREATE_EL, nodeId: useId, tagName: 'use' },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: useId },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: useId,
				name: 'xlink:href',
				value: '#icon-search',
			},
			{ op: MUTATION_OP.CREATE_EL, nodeId: imgId, tagName: 'image' },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: imgId },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: imgId,
				name: 'xlink:href',
				value: '/icons/logo.png',
			},
		);

		host.enqueue(cmds);
		host.flush();

		const svgCalls = new Map(
			env.createElementNSCalls.map((c) => [c.tag.toLowerCase(), c]),
		);
		for (const [lower, expected] of canonicalPairs) {
			const call = svgCalls.get(lower);
			assert.ok(call, `expected createElementNS for ${lower}`);
			assert.equal(call.ns, 'http://www.w3.org/2000/svg');
			assert.equal(call.tag, expected);
		}

		const rootEl = env.shadowRoot.children[0].children[0];
		const svgEl = rootEl.children[0];
		const useEl = svgEl.children[svgEl.children.length - 2];
		const imgEl = svgEl.children[svgEl.children.length - 1];

		// <use> is real SVG element (not inert <template>), has namespaced xlink:href AND mirrored href.
		assert.equal(useEl.namespaceURI, 'http://www.w3.org/2000/svg');
		assert.equal(useEl.getAttribute('href'), '#icon-search');
		assert.ok(
			useEl.nsAttrs.some(
				(a) =>
					a.ns === 'http://www.w3.org/1999/xlink' &&
					a.qname === 'xlink:href' &&
					a.value === '#icon-search',
			),
		);

		// Wait for async blob resolution on <image xlink:href="/icons/logo.png">.
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(imgEl.getAttribute('href'), 'blob:https://host.test/svg-img');
		assert.ok(
			imgEl.nsAttrs.some(
				(a) =>
					a.ns === 'http://www.w3.org/1999/xlink' &&
					a.qname === 'xlink:href' &&
					a.value === 'blob:https://host.test/svg-img',
			),
		);

		host.dispose();
	});

	test('prevents link and form submit leaks, strips form action/target and anchor target, and forwards keyCode/charCode/which', () => {
		const env = createMockHostEnvironment();
		const events = [];
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'vp-safe',
			baseUrl: 'https://www.bing.com/',
			hostDocument: env.hostDoc,
			onEvent: (ev) => events.push(ev),
		});

		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'form' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 1,
				name: 'action',
				value: 'https://www.bing.com/search',
			},
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'target', value: '_top' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },

			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'button' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 2, name: 'type', value: 'submit' },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },

			{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'span' },
			{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 },

			{ op: MUTATION_OP.CREATE_EL, nodeId: 4, tagName: 'a' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 4,
				name: 'href',
				value: 'https://www.bing.com/news',
			},
			{ op: MUTATION_OP.SET_ATTR, nodeId: 4, name: 'target', value: '_blank' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 4 },

			{ op: MUTATION_OP.CREATE_EL, nodeId: 5, tagName: 'span' },
			{ op: MUTATION_OP.APPEND, parentId: 4, childId: 5 },

			{ op: MUTATION_OP.CREATE_EL, nodeId: 6, tagName: 'button' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 6, name: 'type', value: 'button' },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 6 },

			{ op: MUTATION_OP.CREATE_EL, nodeId: 7, tagName: 'input' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 7, name: 'type', value: 'text' },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 7 },
		]);
		host.flush();

		const rootEl = env.shadowRoot.children[0].children[0];
		const formEl = rootEl.children[0];
		const submitBtnEl = formEl.children[0];
		const submitSpanEl = submitBtnEl.children[0];
		const plainBtnEl = formEl.children[1];
		const inputEl = formEl.children[2];
		const linkEl = rootEl.children[1];
		const linkSpanEl = linkEl.children[0];

		// Host <form> has no action/target; host <a> has no target.
		assert.equal(formEl.getAttribute('action'), null);
		assert.equal(formEl.getAttribute('target'), null);
		assert.equal(linkEl.getAttribute('target'), null);

		// Submit event ALWAYS calls preventDefault().
		let submitPrevented = false;
		env.shadowRoot.dispatch('submit', {
			target: formEl,
			composedPath: () => [formEl, rootEl, env.shadowRoot],
			preventDefault() {
				submitPrevented = true;
			},
			stopPropagation() {},
		});
		assert.equal(submitPrevented, true);

		// Click on nested <span> inside <a href> calls preventDefault().
		let linkClickPrevented = false;
		env.shadowRoot.dispatch('click', {
			target: linkSpanEl,
			composedPath: () => [linkSpanEl, linkEl, rootEl, env.shadowRoot],
			preventDefault() {
				linkClickPrevented = true;
			},
			stopPropagation() {},
		});
		assert.equal(linkClickPrevented, true);

		// Middle-click (auxclick) on <a href> is forwarded AND calls preventDefault().
		let auxClickPrevented = false;
		env.shadowRoot.dispatch('auxclick', {
			target: linkSpanEl,
			button: 1,
			composedPath: () => [linkSpanEl, linkEl, rootEl, env.shadowRoot],
			preventDefault() {
				auxClickPrevented = true;
			},
			stopPropagation() {},
		});
		assert.equal(auxClickPrevented, true);
		assert.ok(events.some((e) => e.type === 'auxclick' && e.button === 1));

		// Click on nested <span> inside <button type="submit"> inside <form> calls preventDefault().
		let submitClickPrevented = false;
		env.shadowRoot.dispatch('click', {
			target: submitSpanEl,
			composedPath: () => [
				submitSpanEl,
				submitBtnEl,
				formEl,
				rootEl,
				env.shadowRoot,
			],
			preventDefault() {
				submitClickPrevented = true;
			},
			stopPropagation() {},
		});
		assert.equal(submitClickPrevented, true);

		// Click on <button type="button"> inside <form> does NOT call preventDefault().
		let plainBtnPrevented = false;
		env.shadowRoot.dispatch('click', {
			target: plainBtnEl,
			composedPath: () => [plainBtnEl, formEl, rootEl, env.shadowRoot],
			preventDefault() {
				plainBtnPrevented = true;
			},
			stopPropagation() {},
		});
		assert.equal(plainBtnPrevented, false);

		// Keyboard events forward keyCode, charCode, and which.
		env.shadowRoot.dispatch('keydown', {
			target: inputEl,
			key: 'Enter',
			code: 'Enter',
			keyCode: 13,
			charCode: 0,
			which: 13,
			stopPropagation() {},
		});
		const kd = events.find((e) => e.type === 'keydown');
		assert.ok(kd);
		assert.equal(kd.key, 'Enter');
		assert.equal(kd.code, 'Enter');
		assert.equal(kd.keyCode, 13);
		assert.equal(kd.charCode, 0);
		assert.equal(kd.which, 13);

		host.dispose();
	});
});

describe('Dark mode, specificity preservation, WASM ABI parity, and lazy ScopedStyleEngine', () => {
	test('JS and WASM paths match on specificity, color-scheme, ABI flags, media queries, and edge cases', () => {
		const specCss = `
			html { color: red; }
			body { color: blue; }
			html.dark { color: white; }
			body#app { color: green; }
			html[dir="rtl"] { direction: rtl; }
			*|html { margin: 0; }
			*|body { padding: 0; }
			:root { --accent: pink; }
			:is(html, body) { box-sizing: border-box; }
			@container style(--theme: dark) { .card { color: var(--fg-accent); } }
			@keyframes pulse { from { --progress: 0; opacity: var(--a); } to { --progress: 1; } }
			@starting-style { .popover { opacity: 0; } }
			@scope (html.dark) to (body > .footer) { .item { color: white; } }
			html { font-size: 10px; @media (min-width: 700px) { font-size: 12px; } }
		`;
		const mediaCss = `
			:root { color-scheme: light dark; }
			.only-scheme { color-scheme: only dark light; }
			.var-scheme { color-scheme: var(--cs, light dark); }
			.nested-var-scheme { color-scheme: var(--a, var(--b, only light dark)); }
			.ld { color: light-dark(black, white); }
			@media (color-gamut: p3) and (prefers-contrast: more) and (prefers-reduced-transparency: reduce) and (inverted-colors: inverted) {
				.hdr { opacity: 1; }
			}
			@media (min-width: calc(768px + 1px)) { .calc-ok { display: block; } }
			@media (min-width: calc(800px + 1px)) { .calc-no { display: none; } }
			@media not (unknown-feature: foo) { .unk { display: none; } }
			@media (prefers-color-scheme) { .has-pcs { display: block; } }
		`;
		const shadowCss = `
			:host-context(html[dark]) .item { color: white; }
			:host-context(:root.dark) .item2 { color: gray; }
			@media (color-gamut: p3) { .p3-shadow { color: color(display-p3 1 0 0); } }
		`;
		const env = {
			width: 800,
			height: 600,
			dpr: 2,
			colorScheme: 'dark',
			mediaType: 'screen',
			prefersContrast: 'more',
			prefersReducedTransparency: 'reduce',
			invertedColors: 'inverted',
			colorGamut: 'p3',
		};

		try {
			for (const useWasm of [true, false]) {
				setScopedCssWasmEnabled(useWasm);
				const spec = scopeCSS(specCss, {
					instanceId: 'parity',
					namespaceCustomProps: true,
				});
				assert.ok(
					spec.css.includes('div:where(.vdom-html) { color: red; }'),
					`useWasm=${useWasm}`,
				);
				assert.ok(spec.css.includes('div:where(.vdom-body) { color: blue; }'));
				assert.ok(
					spec.css.includes('div:where(.vdom-html).dark { color: white; }'),
				);
				assert.ok(
					spec.css.includes('div:where(.vdom-body)#app { color: green; }'),
				);
				assert.ok(
					spec.css.includes(
						'div:where(.vdom-html)[dir="rtl"] { direction: rtl; }',
					),
				);
				assert.ok(spec.css.includes('div:where(.vdom-html) { margin: 0; }'));
				assert.ok(spec.css.includes('div:where(.vdom-body) { padding: 0; }'));
				assert.ok(
					spec.css.includes('.vdom-html { --vdom-parity-accent: pink; }'),
				);
				assert.ok(
					spec.css.includes(
						':is(div:where(.vdom-html), div:where(.vdom-body))',
					),
				);
				assert.ok(
					spec.css.includes('@container style(--vdom-parity-theme: dark)'),
					`useWasm=${useWasm}: ${spec.css}`,
				);
				assert.ok(
					spec.css.includes('--vdom-parity-progress: 0;'),
					`useWasm=${useWasm}: ${spec.css}`,
				);
				assert.ok(
					spec.css.includes('@starting-style { .popover { opacity: 0; } }'),
				);
				assert.ok(
					spec.css.includes(
						'@scope (div:where(.vdom-html).dark) to (div:where(.vdom-body) > .footer)',
					),
				);
				assert.ok(spec.css.includes('font-size: 12px; --vdom-rem: 12px;'));

				const mc = scopeCSS(mediaCss, {
					instanceId: 'parity-m',
					mediaEnv: env,
				});
				assert.equal(mc.hasMediaRules, true);
				assert.ok(mc.css.includes('color-scheme: dark;'));
				assert.ok(mc.css.includes('color-scheme: only dark;'));
				assert.ok(
					mc.css.includes('color-scheme: var(--cs, dark);'),
					`useWasm=${useWasm}: ${mc.css}`,
				);
				assert.ok(
					mc.css.includes('color-scheme: var(--a, var(--b, only dark));'),
					`useWasm=${useWasm}: ${mc.css}`,
				);
				const scopeDirect = scopeCSS(
					'@scope (.card) { color: red; p { color: blue; } }',
					{ instanceId: 'scope-direct' },
				);
				assert.ok(
					scopeDirect.css.includes(
						'@scope (.card) { color: red; p { color: blue; } }',
					),
					`useWasm=${useWasm}: ${scopeDirect.css}`,
				);
				assert.ok(mc.css.includes('.hdr { opacity: 1; }'));
				assert.ok(mc.css.includes('.calc-ok { display: block; }'));
				assert.ok(!mc.css.includes('.calc-no'));
				assert.ok(!mc.css.includes('.unk'));
				assert.ok(mc.css.includes('.has-pcs { display: block; }'));

				const sr = scopeCSS(shadowCss, {
					instanceId: 'parity-sr',
					shadowRootMode: true,
					mediaEnv: env,
				});
				assert.ok(
					sr.css.includes(':host-context(div:where(.vdom-html)[dark]) .item'),
				);
				assert.ok(sr.css.includes(':host-context(.vdom-html.dark) .item2'));
				assert.ok(sr.css.includes('.p3-shadow'));
			}
		} finally {
			setScopedCssWasmEnabled(true);
		}

		// Non-ASCII custom property name in var()
		const nonAscii = scopeCSS('.t { color: var(--色); }', {
			instanceId: 'uni',
			namespaceCustomProps: true,
		});
		assert.ok(nonAscii.css.includes('var(--vdom-uni-色)'));

		// Default :host color-scheme is light, explicit colorScheme is honored
		assert.ok(buildHostResetCSS().includes('color-scheme: light;'));
		assert.ok(
			buildHostResetCSS({ colorScheme: 'dark' }).includes(
				'color-scheme: dark;',
			),
		);

		// evaluateMediaQuery parity checks
		assert.equal(evaluateMediaQuery('(prefers-color-scheme)', env), true);
		assert.equal(evaluateMediaQuery('not (unknown-feature: foo)', env), false);
		assert.equal(
			evaluateMediaQuery(
				'only\t\nscreen and (min-width: calc(768px + 1px))',
				env,
			),
			true,
		);
		assert.equal(evaluateMediaQuery('not\t\nscreen', env), false);
	});

	test('ScopedStyleEngine compiles lazily and resolves nested parens in var() fallbacks', () => {
		const doc = new VirtualDocument('https://example.com');
		const div = doc.createElement('div');
		div.setAttribute('class', 'box');
		doc.appendChild(div);

		const engine = new ScopedStyleEngine('lazy-vp');
		// addStylesheet stores raw CSS without compiling immediately.
		const added = engine.addStylesheet(`
			.box {
				background: var(--bg, rgb(1, 2, 3));
				color: var(--fg, var(--fallback-fg, rgb(4, 5, 6)));
			}
		`);
		assert.equal(typeof added.sheetId, 'number');

		const cs = engine.getComputedStyle(div);
		assert.equal(cs.getPropertyValue('background'), 'rgb(1, 2, 3)');
		assert.equal(cs.getPropertyValue('color'), 'rgb(4, 5, 6)');

		assert.equal(engine.removeStylesheet(added.sheetId), true);
		assert.equal(
			engine.getComputedStyle(div).getPropertyValue('background'),
			'',
		);
	});

	test('ScopedStyleEngine orders @layer before unlayered rules and recurses into nested, @scope, and @container blocks', () => {
		const doc = new VirtualDocument('https://example.com');
		const card = doc.createElement('div');
		card.setAttribute('class', 'card');
		const p = doc.createElement('p');
		const btn = doc.createElement('button');
		btn.setAttribute('class', 'btn active');
		card.appendChild(p);
		card.appendChild(btn);
		doc.appendChild(card);

		const engine = new ScopedStyleEngine('layer-nest-vp');
		engine.addStylesheet(`
			@layer base, theme;
			@layer theme {
				div.card.card { color: green; background: white !important; }
			}
			@layer base {
				.card { color: blue; background: black !important; }
			}
			.card { color: red; background: gray !important; }
			@scope (.card) {
				padding: 8px;
				p { font-size: 14px; }
			}
			@container (min-width: 100px) {
				.btn {
					display: inline-flex;
					&.active { opacity: 0.9; }
				}
			}
		`);

		const cardCs = engine.getComputedStyle(card);
		assert.equal(cardCs.getPropertyValue('color'), 'red');
		assert.equal(cardCs.getPropertyValue('background'), 'black');
		assert.equal(cardCs.getPropertyValue('padding'), '8px');
		assert.equal(
			engine.getComputedStyle(p).getPropertyValue('font-size'),
			'14px',
		);
		const btnCs = engine.getComputedStyle(btn);
		assert.equal(btnCs.getPropertyValue('display'), 'inline-flex');
		assert.equal(btnCs.getPropertyValue('opacity'), '0.9');
	});

	test('isRootSubjectSelector ignores functional pseudo-classes and attribute strings (JS parity with scopedCss.wasm)', () => {
		const css = [
			':not(html) { font-size: 12px; }',
			':not(:root) { font-size: 13px; }',
			'div:has(:root) { font-size: 14px; }',
			':is(html, body) { font-size: 15px; }',
			'[data-cls=".vdom-html"] { font-size: 16px; }',
			'html:not(.style-scope) { font-size: 10px; }',
			':root.dark { font-size: 18px; }',
		].join('\n');
		const res = scopeCSS(css, {
			instanceId: 'vp-root-subj',
			scopeRemUnits: true,
		});
		assert.equal(
			res.css.includes(':not(div:where(.vdom-html)) { font-size: 12px; }'),
			true,
		);
		assert.equal(
			res.css.includes(':not(.vdom-html) { font-size: 13px; }'),
			true,
		);
		assert.equal(res.css.includes('--vdom-rem: 12px'), false);
		assert.equal(res.css.includes('--vdom-rem: 13px'), false);
		assert.equal(res.css.includes('--vdom-rem: 14px'), false);
		assert.equal(res.css.includes('--vdom-rem: 15px'), false);
		assert.equal(res.css.includes('--vdom-rem: 16px'), false);
		assert.equal(res.css.includes('--vdom-rem: 10px;'), true);
		assert.equal(res.css.includes('--vdom-rem: 18px;'), true);
	});
});
