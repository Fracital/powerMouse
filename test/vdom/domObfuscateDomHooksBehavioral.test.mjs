import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadObfuscateDomHooks() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/dom/obfuscateDomHooks.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

function makeFakeElement(tag = 'DIV', attrs = {}) {
	const store = new Map(Object.entries(attrs));
	return {
		tagName: tag,
		namespaceURI: 'http://www.w3.org/1999/xhtml',
		store,
		getAttribute: (name) => store.get(name) ?? null,
		setAttribute: (name, value) => store.set(name, String(value)),
		hasAttribute: (name) => store.has(name),
		removeAttribute: (name) => store.delete(name),
		getAttributeNames: () => [...store.keys()],
		getAttributeNS: (_ns, name) => store.get(name) ?? null,
		setAttributeNS: (_ns, name, value) => store.set(name, String(value)),
		hasAttributeNS: (_ns, name) => store.has(name),
		removeAttributeNS: (_ns, name) => store.delete(name),
	};
}

test('obfuscateDomHooks installs CSS, attr, selector, tag, and element obfuscation/deobfuscation round-trips', async () => {
	const { obfuscateDomHooks } = await loadObfuscateDomHooks();

	const elProto = {
		getAttribute(name) {
			return this.store.get(name) ?? null;
		},
		setAttribute(name, value) {
			this.store.set(name, String(value));
		},
		hasAttribute(name) {
			return this.store.has(name);
		},
		removeAttribute(name) {
			this.store.delete(name);
		},
		getAttributeNames() {
			return [...this.store.keys()];
		},
		getAttributeNS(_ns, name) {
			return this.store.get(name) ?? null;
		},
		setAttributeNS(_ns, name, value) {
			this.store.set(name, String(value));
		},
		hasAttributeNS(_ns, name) {
			return this.store.has(name);
		},
		removeAttributeNS(_ns, name) {
			this.store.delete(name);
		},
		get innerHTML() {
			return '';
		},
		set innerHTML(_v) {},
		get outerHTML() {
			return '';
		},
		set outerHTML(_v) {},
	};
	const nodeProto = {
		appendChild() {},
		removeChild() {},
		get textContent() {
			return '';
		},
		set textContent(_v) {},
	};
	const globalObj = {
		Object,
		Element: { prototype: elProto },
		Node: { prototype: nodeProto },
		Document: { prototype: {} },
		DocumentFragment: { prototype: {} },
		HTMLMetaElement: { prototype: {} },
		HTMLScriptElement: { prototype: {} },
		HTMLIFrameElement: { prototype: {} },
		HTMLFrameElement: { prototype: {} },
		HTMLSlotElement: { prototype: {} },
		DOMException,
		document: { documentElement: null },
	};
	const client = {
		global: globalObj,
		groupClient: { __pristineShadow: null },
	};
	const env = {
		proxyModule: {
			wrapFunction: (fn, hook) =>
				function (...args) {
					return hook(fn, this, args);
				},
		},
		nativeElement: elProto,
		nativeNode: nodeProto,
		prefix: 'x-stomp-',
	};

	obfuscateDomHooks(client, 'test-key-42', env);

	assert.equal(typeof client.obfuscateCSS, 'function');
	assert.equal(typeof client.deobfuscateCSS, 'function');
	assert.equal(typeof client.obfuscateElement, 'function');
	assert.equal(typeof client.deobfuscateElement, 'function');

	// CSS and selector obfuscation changes identifiers and round-trips back.
	const css = '#hero .card { color: red; }';
	const obfCss = client.obfuscateCSS(css);
	assert.notEqual(obfCss, css);
	assert.equal(client.deobfuscateCSS(obfCss), css);

	// ID/class/attr helpers round-trip cleanly.
	const obfIdVal = client.obfuscateId('main-header');
	assert.notEqual(obfIdVal, 'main-header');
	assert.equal(client.deobfuscateAttr('id', obfIdVal), 'main-header');

	// Element obfuscate/deobfuscate restores id and class attributes.
	const el = makeFakeElement('DIV', {
		id: 'banner',
		class: 'primary featured',
	});
	client.obfuscateElement(el, ['id', 'class']);
	assert.notEqual(el.store.get('id'), 'banner');
	assert.notEqual(el.store.get('class'), 'primary featured');

	client.deobfuscateElement(el);
	assert.equal(el.store.get('id'), 'banner');
	assert.equal(el.store.get('class'), 'primary featured');
});
