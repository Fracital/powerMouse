import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleRewriterRealm() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/inject/dom/rewriterRealm.ts';`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-trusted',
				setup(build) {
					build.onResolve({ filter: /trusted$/ }, () => ({
						path: 'stub-trusted',
						namespace: 'stub-trusted',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-trusted' }, () => ({
						contents: `export const trustedScript = (s) => s;`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return result.outputFiles[0].text;
}

async function withFakeRealmDOM(
	{ onAppendScript, textThrows = false, evalResult = null } = {},
	fn,
) {
	const keys = [
		'Node',
		'Element',
		'Document',
		'HTMLIFrameElement',
		'HTMLScriptElement',
	];
	const saved = Object.fromEntries(
		keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
	);

	const appended = [];
	const removed = [];
	const shadowAppended = [];
	const iframeRealm = {
		document: null,
		eval(code) {
			return evalResult ? evalResult(code) : eval(code);
		},
	};

	class FakeNode {
		appendChild(child) {
			appended.push({ parent: this, child });
			if (child.tagName === 'SCRIPT' && onAppendScript) onAppendScript(child);
			return child;
		}
		removeChild(child) {
			removed.push({ parent: this, child });
			return child;
		}
		set textContent(v) {
			this._textContent = v;
		}
		get textContent() {
			return this._textContent ?? '';
		}
	}
	class FakeElement extends FakeNode {
		constructor(tag) {
			super();
			this.tagName = tag.toUpperCase();
			this._attrs = {};
		}
		setAttribute(k, v) {
			this._attrs[k] = v;
		}
		attachShadow(init) {
			const root = new FakeNode();
			root.mode = init.mode;
			root.appendChild = (c) => {
				shadowAppended.push(c);
				return c;
			};
			this._shadow = root;
			return root;
		}
	}
	class FakeIFrame extends FakeElement {
		get contentWindow() {
			return iframeRealm;
		}
	}
	class FakeScript extends FakeElement {
		set text(v) {
			if (textThrows) throw new Error('XML script');
			this._text = v;
		}
		get text() {
			return this._text ?? '';
		}
	}
	class FakeDocument extends FakeNode {
		constructor() {
			super();
			this._docEl = new FakeElement('html');
		}
		get documentElement() {
			return this._docEl;
		}
		createElement(tag) {
			if (tag === 'iframe') return new FakeIFrame('iframe');
			if (tag === 'script') return new FakeScript('script');
			return new FakeElement(tag);
		}
	}

	const doc = new FakeDocument();
	iframeRealm.document = doc;

	const classes = {
		Node: FakeNode,
		Element: FakeElement,
		Document: FakeDocument,
		HTMLIFrameElement: FakeIFrame,
		HTMLScriptElement: FakeScript,
	};
	for (const [k, v] of Object.entries(classes)) {
		Object.defineProperty(globalThis, k, { configurable: true, value: v });
	}

	try {
		const code = await bundleRewriterRealm();
		const mod = await import(
			`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
		);
		await fn({ mod, doc, iframeRealm, appended, removed, shadowAppended });
	} finally {
		for (const [k, desc] of Object.entries(saved)) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	}
}

test('libraryFactoryFromScript runs nonce script, falls back to textContent for XML, and cleans up', async () => {
	const targetGlobal = {};
	await withFakeRealmDOM(
		{
			onAppendScript(script) {
				targetGlobal.$myFactory = () => 'ok';
				assert.equal(script._attrs.nonce, 'n-123');
				assert.equal(script._text, 'code()');
			},
		},
		({ mod, doc, removed }) => {
			const fn = mod.libraryFactoryFromScript(
				doc,
				'code()',
				'n-123',
				'$myFactory',
				targetGlobal,
			);
			assert.equal(typeof fn, 'function');
			assert.equal(fn(), 'ok');
			assert.equal('$myFactory' in targetGlobal, false);
			assert.equal(removed.length, 1);
		},
	);

	// XML fallback when script.text setter throws
	const xmlGlobal = {};
	await withFakeRealmDOM(
		{
			textThrows: true,
			onAppendScript(script) {
				assert.equal(script._textContent, 'xml-code()');
			},
		},
		({ mod, doc, removed }) => {
			const fn = mod.libraryFactoryFromScript(
				doc,
				'xml-code()',
				'n-xml',
				'$xmlFactory',
				xmlGlobal,
			);
			assert.equal(fn, null);
			assert.equal('$xmlFactory' in xmlGlobal, false);
			assert.equal(removed.length, 1);
		},
	);
});

test('createRewriterRealm evaluates factory in hidden closed shadow root and removes host', async () => {
	await withFakeRealmDOM({}, ({ mod, doc, appended, removed }) => {
		const lib = mod.createRewriterRealm(
			doc,
			() => () => ({ rewrite: true }),
			null,
			true,
		);
		assert.deepEqual(lib, { rewrite: true });
		// Hidden mode appends iframe into a closed shadow root on a div, then appends the div to docEl
		assert.equal(appended[0].child.tagName, 'IFRAME');
		assert.equal(appended[0].parent.mode, 'closed');
		assert.equal(appended[1].child.tagName, 'DIV');
		assert.equal(removed[0].child, appended[1].child);
	});
});

test('createRewriterRealm supports nonce script path and returns null on error or non-object lib', async () => {
	await withFakeRealmDOM(
		{
			onAppendScript(script) {
				// Simulate the script assigning $stomp$realm = factory
				globalThis.$stomp$realm = () => ({ nonceLib: true });
				assert.equal(script._attrs.nonce, 'nonce-9');
			},
		},
		({ mod, doc, iframeRealm, removed }) => {
			Object.setPrototypeOf(iframeRealm, null);
			// Assign target on iframeRealm itself
			const lib = mod.createRewriterRealm(
				doc,
				() => () => ({ nonceLib: true }),
				'nonce-9',
				false,
			);
			assert.equal(lib, null);
			delete globalThis.$stomp$realm;
			// Both the inner nonce script and the iframe are removed in finally
			assert.equal(removed.length, 2);
		},
	);

	await withFakeRealmDOM({}, ({ mod, doc, removed }) => {
		assert.equal(
			mod.createRewriterRealm(doc, () => {
				throw new Error('no factory');
			}),
			null,
		);
		assert.equal(
			mod.createRewriterRealm(doc, () => () => 'not-an-object'),
			null,
		);
		// Second call appended and removed iframe in finally
		assert.equal(removed.length, 1);
	});
});
