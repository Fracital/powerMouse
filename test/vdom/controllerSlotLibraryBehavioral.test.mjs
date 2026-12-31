import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

function installDomProtos() {
	const saved = {
		Document: globalThis.Document,
		Node: globalThis.Node,
		Element: globalThis.Element,
		HTMLIFrameElement: globalThis.HTMLIFrameElement,
		HTMLScriptElement: globalThis.HTMLScriptElement,
	};

	class FakeNode {
		constructor() {
			this.children = [];
			this._textContent = '';
		}
		appendChild(child) {
			this.children.push(child);
			return child;
		}
		removeChild(child) {
			const i = this.children.indexOf(child);
			if (i !== -1) this.children.splice(i, 1);
			return child;
		}
		get textContent() {
			return this._textContent;
		}
		set textContent(v) {
			this._textContent = String(v);
		}
	}
	class FakeElement extends FakeNode {
		constructor(tag) {
			super();
			this.tagName = tag;
			this.attrs = {};
		}
		setAttribute(k, v) {
			this.attrs[k] = v;
		}
		attachShadow() {
			return new FakeNode();
		}
	}
	class FakeHTMLIFrameElement extends FakeElement {
		constructor() {
			super('iframe');
			this._contentWindow = { eval: (code) => eval(code) };
		}
		get contentWindow() {
			return this._contentWindow;
		}
	}
	class FakeHTMLScriptElement extends FakeElement {
		constructor() {
			super('script');
			this._text = '';
		}
		get text() {
			return this._text;
		}
		set text(v) {
			this._text = String(v);
		}
	}
	class FakeDocument extends FakeNode {
		constructor() {
			super();
			this._documentElement = new FakeElement('html');
		}
		get documentElement() {
			return this._documentElement;
		}
		createElement(tag) {
			if (tag === 'iframe') return new FakeHTMLIFrameElement();
			if (tag === 'script') return new FakeHTMLScriptElement();
			return new FakeElement(tag);
		}
	}

	globalThis.Node = FakeNode;
	globalThis.Element = FakeElement;
	globalThis.HTMLIFrameElement = FakeHTMLIFrameElement;
	globalThis.HTMLScriptElement = FakeHTMLScriptElement;
	globalThis.Document = FakeDocument;

	return {
		FakeDocument,
		restore() {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete globalThis[k];
				else globalThis[k] = v;
			}
		},
	};
}

async function bundleCombined() {
	const entry = `
		export { shareSlotLibrary } from './src/controller/slotLibrary.ts';
		export { helperNames } from './src/helperNames.ts';
		export { slotLibraryName } from './src/slotShare.ts';
		export {
			ACTIVATION_FACTORY,
			BUILD,
			DEFERRED_FACTORY,
			LIGHT_FACTORY,
			PASSKEYS_FACTORY,
		} from './src/version.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

test('shareSlotLibrary guards empty input, missing globals, and non-function factories', async () => {
	const protos = installDomProtos();
	const mod = await bundleCombined();
	const origWindow = globalThis.window;
	const origDoc = globalThis.document;
	const origWarn = console.warn;
	const warns = [];
	console.warn = (...args) => warns.push(args);

	try {
		assert.equal(mod.shareSlotLibrary(null, {}), false);
		assert.equal(mod.shareSlotLibrary('', {}), false);

		delete globalThis.window;
		delete globalThis.document;
		assert.equal(mod.shareSlotLibrary('x', {}), false);

		globalThis.window = {};
		globalThis.document = new protos.FakeDocument();

		// Non-function light factory returns false.
		assert.equal(
			mod.shareSlotLibrary(`globalThis.${mod.LIGHT_FACTORY}=123;`, {}),
			false,
		);

		// Invalid JS catches, warns, and returns false.
		assert.equal(mod.shareSlotLibrary('syntax {{{ error', {}), false);
		assert.equal(warns.length, 1);
	} finally {
		console.warn = origWarn;
		if (origWindow === undefined) delete globalThis.window;
		else globalThis.window = origWindow;
		if (origDoc === undefined) delete globalThis.document;
		else globalThis.document = origDoc;
		protos.restore();
	}
});

test('shareSlotLibrary splits deferred statements, freezes share, and preserves existing property', async () => {
	const protos = installDomProtos();
	const mod = await bundleCombined();
	const origWindow = globalThis.window;
	const origDoc = globalThis.document;
	const fakeWindow = {};
	const fakeDoc = new protos.FakeDocument();

	globalThis.window = fakeWindow;
	globalThis.document = fakeDoc;

	try {
		const build = mod.BUILD;
		const file = [
			`globalThis.${mod.LIGHT_FACTORY}=function(){return {build:${JSON.stringify(build)},ok:true};};`,
			`globalThis.${mod.DEFERRED_FACTORY}=function(){return 'def';};`,
			`globalThis.${mod.PASSKEYS_FACTORY}=function(){return 'pk';};`,
			`globalThis.${mod.ACTIVATION_FACTORY}=function(){return 'act';};`,
		].join('\n');

		const cfg = { names: { client: '$stomp$c1' } };
		assert.equal(mod.shareSlotLibrary(file, cfg), true);

		const key = mod.slotLibraryName(mod.helperNames(cfg).client);
		const desc = Reflect.getOwnPropertyDescriptor(fakeWindow, key);
		assert.ok(desc);
		assert.equal(desc.enumerable, false);
		assert.equal(desc.writable, false);
		assert.equal(desc.configurable, false);
		assert.equal(Object.isFrozen(desc.value), true);
		assert.equal(desc.value.build, build);
		assert.equal(desc.value.rewriter.ok, true);
		assert.equal(Object.isFrozen(desc.value.deferred), true);
		assert.ok(desc.value.deferred[mod.ACTIVATION_FACTORY].includes("'act'"));
		assert.ok(desc.value.deferred[mod.PASSKEYS_FACTORY].includes("'pk'"));
		assert.ok(desc.value.deferred[mod.DEFERRED_FACTORY].includes("'def'"));
		// The temporary iframe was removed from documentElement.
		assert.equal(fakeDoc.documentElement.children.length, 0);

		// Calling again returns true based on matching existing BUILD.
		assert.equal(mod.shareSlotLibrary('ignored', cfg), true);

		// Mismatched rewriter build returns false without defining property.
		const cfg2 = { names: { client: '$stomp$c2' } };
		const badBuild = `globalThis.${mod.LIGHT_FACTORY}=function(){return {build:'wrong'};};`;
		assert.equal(mod.shareSlotLibrary(badBuild, cfg2), false);
		const key2 = mod.slotLibraryName(mod.helperNames(cfg2).client);
		assert.equal(Reflect.getOwnPropertyDescriptor(fakeWindow, key2), undefined);
	} finally {
		if (origWindow === undefined) delete globalThis.window;
		else globalThis.window = origWindow;
		if (origDoc === undefined) delete globalThis.document;
		else globalThis.document = origDoc;
		protos.restore();
	}
});
