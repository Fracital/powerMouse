import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}css-transform-rem-svg-vars-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: [
			`export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			`export { ScopedStyleEngine, resolveRootFontSizeForRem, namespaceCustomPropertiesInValue } from './src/vdom/ScopedCSS.ts';`,
			`export { ViewportHost } from './src/vdom/ViewportHost.ts';`,
			`export { MUTATION_OP } from './src/vdom/index.ts';`,
		].join('\n'),
		resolveDir: root,
		sourcefile: 'css-transform-rem-svg-vars-entry.ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	MUTATION_OP,
	ScopedStyleEngine,
	ViewportHost,
	VirtualDocument,
	namespaceCustomPropertiesInValue,
	resolveRootFontSizeForRem,
} = await import(pathToFileURL(bundlePath).href);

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

	const makeNode = (nodeType, tagName = '', namespaceURI = null) => {
		const attrs = new Map();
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
			style: makeStyle(),
			get firstChild() {
				return children[0] ?? null;
			},
			setAttribute(k, v) {
				attrs.set(k, String(v));
			},
			setAttributeNS(_ns, qname, v) {
				attrs.set(qname, String(v));
			},
			removeAttribute(k) {
				attrs.delete(k);
			},
			removeAttributeNS(_ns, localName) {
				attrs.delete(localName);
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
					for (const item of items) node.appendChild(item);
					return child;
				}
				if (child.parentNode && child.parentNode !== node) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = node;
				children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				const idx = children.indexOf(ref);
				if (idx < 0) return node.appendChild(child);
				if (child.parentNode && child.parentNode !== node) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = node;
				children.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = children.indexOf(child);
				if (idx >= 0) children.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			remove() {
				if (node.parentNode) node.parentNode.removeChild(node);
			},
			addEventListener() {},
			removeEventListener() {},
			querySelectorAll() {
				return [];
			},
			getBoundingClientRect() {
				return {
					left: 0,
					top: 0,
					right: 0,
					bottom: 0,
					width: 0,
					height: 0,
					x: 0,
					y: 0,
				};
			},
		};
		return node;
	};

	const head = makeNode(1, 'head');
	const shadowRoot = makeNode(11, '#shadow-root');
	const hostDoc = {
		head,
		body: makeNode(1, 'body'),
		documentElement: makeNode(1, 'html'),
		createElement(tag) {
			return makeNode(1, tag, null);
		},
		createElementNS(ns, tag) {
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
		addEventListener() {},
		removeEventListener() {},
	};

	const hostEl = {
		ownerDocument: hostDoc,
		style: makeStyle(),
		attachShadow() {
			return shadowRoot;
		},
		getBoundingClientRect() {
			return {
				left: 0,
				top: 0,
				right: 800,
				bottom: 600,
				width: 800,
				height: 600,
				x: 0,
				y: 0,
			};
		},
	};

	return { hostDoc, hostEl, shadowRoot };
}

describe('resolveRootFontSizeForRem (f2436a569)', () => {
	test('returns null for var() root font-size values', () => {
		assert.equal(resolveRootFontSizeForRem('var(--ipt-font-root-size)'), null);
		assert.equal(resolveRootFontSizeForRem('  VAR(--base-size, 16px)  '), null);
		assert.equal(resolveRootFontSizeForRem('calc(var(--base) * 1.2)'), null);
		assert.equal(resolveRootFontSizeForRem('inherit'), null);
	});

	test('resolves percentage and relative root font-size values against 16px', () => {
		assert.equal(resolveRootFontSizeForRem('100%'), '16px');
		assert.equal(resolveRootFontSizeForRem('62.5%'), '10px');
		assert.equal(resolveRootFontSizeForRem('1.5rem'), '24px');
	});
});

describe('ScopedStyleEngine.getComputedStyle transform serialization (ad8918d59)', () => {
	test('serializes translateY(-100%), translate3d(), scale(), and none as matrix()/matrix3d()/none', () => {
		const doc = new VirtualDocument('https://example.com');
		const geomById = new Map();
		doc._readGeometry = (nodeId) => geomById.get(nodeId) ?? null;

		const engine = new ScopedStyleEngine('transform-test');

		const divY = doc.createElement('div');
		divY.setAttribute('style', 'transform: translateY(-100%)');
		doc.appendChild(divY);
		geomById.set(divY.nodeId, { width: 200, height: 80 });
		assert.equal(
			engine.getComputedStyle(divY).getPropertyValue('transform'),
			'matrix(1, 0, 0, 1, 0, -80)',
		);

		// Without element geometry, percentage translation resolves against 0px.
		const divYNoGeom = doc.createElement('div');
		divYNoGeom.setAttribute('style', 'transform: translateY(-100%)');
		doc.appendChild(divYNoGeom);
		assert.equal(
			engine.getComputedStyle(divYNoGeom).getPropertyValue('transform'),
			'matrix(1, 0, 0, 1, 0, 0)',
		);

		const div3d = doc.createElement('div');
		div3d.setAttribute('style', 'transform: translate3d(10px, 20px, 30px)');
		doc.appendChild(div3d);
		assert.equal(
			engine.getComputedStyle(div3d).getPropertyValue('transform'),
			'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1)',
		);

		const divScale = doc.createElement('div');
		divScale.setAttribute('style', 'transform: scale(2)');
		doc.appendChild(divScale);
		assert.equal(
			engine.getComputedStyle(divScale).getPropertyValue('transform'),
			'matrix(2, 0, 0, 2, 0, 0)',
		);

		const divNone = doc.createElement('div');
		divNone.setAttribute('style', 'transform: none');
		doc.appendChild(divNone);
		assert.equal(
			engine.getComputedStyle(divNone).getPropertyValue('transform'),
			'none',
		);

		const divChained = doc.createElement('div');
		divChained.setAttribute('style', 'transform: translateX(10px) scale(2)');
		doc.appendChild(divChained);
		assert.equal(
			engine.getComputedStyle(divChained).getPropertyValue('transform'),
			'matrix(2, 0, 0, 2, 10, 0)',
		);
	});
});

describe('SVG custom property namespacing (b3d015e48)', () => {
	test('namespaceCustomPropertiesInValue rewrites var(--...) and preserves fallbacks and non-var values', () => {
		assert.equal(
			namespaceCustomPropertiesInValue('var(--icon-fill)', 'vdom-abc'),
			'var(--vdom-abc-icon-fill)',
		);
		assert.equal(
			namespaceCustomPropertiesInValue(
				'var(--icon-fill, var(--fallback, #fff))',
				'vdom-abc',
			),
			'var(--vdom-abc-icon-fill, var(--vdom-abc-fallback, #fff))',
		);
		assert.equal(namespaceCustomPropertiesInValue('#ff0000', 'vdom-abc'), '#ff0000');
		assert.equal(
			namespaceCustomPropertiesInValue('url(#grad)', 'vdom-abc'),
			'url(#grad)',
		);
	});

	test('ViewportHost namespaces var(--...) on SVG presentation attributes only', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'svgvars',
			baseUrl: 'https://example.com/',
			hostDocument: env.hostDoc,
			namespaceCustomProps: true,
		});

		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'svg' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'path' },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 2,
				name: 'fill',
				value: 'var(--brand-fill)',
			},
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 2,
				name: 'stroke',
				value: 'var(--brand-stroke, currentColor)',
			},
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 2,
				name: 'data-raw',
				value: 'var(--keep-unmodified)',
			},
			{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'div' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 3 },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 3,
				name: 'fill',
				value: 'var(--html-fill)',
			},
		]);
		host.flush();

		const rootEl = env.shadowRoot.children[0];
		const mountEl =
			rootEl.children[0]?.tagName === 'svg' ? rootEl : rootEl.children[0];
		const svgEl = mountEl.children[0];
		const pathEl = svgEl.children[0];
		const divEl = mountEl.children[1];

		assert.equal(svgEl.tagName, 'svg');
		assert.equal(pathEl.tagName, 'path');
		assert.equal(pathEl.namespaceURI, 'http://www.w3.org/2000/svg');
		assert.equal(pathEl.getAttribute('fill'), 'var(--vdom-svgvars-brand-fill)');
		assert.equal(
			pathEl.getAttribute('stroke'),
			'var(--vdom-svgvars-brand-stroke, currentColor)',
		);
		assert.equal(pathEl.getAttribute('data-raw'), 'var(--keep-unmodified)');
		assert.equal(divEl.getAttribute('fill'), 'var(--html-fill)');

		host.dispose();
	});
});
