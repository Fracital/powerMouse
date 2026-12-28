import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let vdomMod;
let mdnMod;
let workerMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-meta-element-'));
	const vdomOut = path.join(tmpDir, 'vdom.mjs');
	const mdnOut = path.join(tmpDir, 'mdnHtmlElements.mjs');
	const workerOut = path.join(tmpDir, 'vdomWorker.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/index.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: vdomOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/mdnHtmlElements.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: mdnOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/vdomWorker.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: workerOut,
			logLevel: 'silent',
		}),
	]);
	vdomMod = await import(pathToFileURL(vdomOut).href);
	mdnMod = await import(pathToFileURL(mdnOut).href);
	workerMod = await import(pathToFileURL(workerOut).href);
	if (typeof vdomMod.preloadVdomCoreWasm === 'function') {
		await vdomMod.preloadVdomCoreWasm();
	}
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('VirtualHTMLMetaElement reflected properties', () => {
	test('reflects content, name, httpEquiv, media, and scheme via createHtmlElementForTag("meta")', () => {
		const doc = vdomMod.parseHTMLDocument(
			'<!doctype html><html><head></head><body></body></html>',
			'https://www.notion.so/',
		);
		const meta = mdnMod.createHtmlElementForTag(doc, 'meta');
		assert.equal(meta.localName, 'meta');
		assert.ok(meta instanceof mdnMod.VirtualHTMLMetaElement);

		assert.equal(meta.content, '');
		assert.equal(meta.name, '');
		assert.equal(meta.httpEquiv, '');
		assert.equal(meta.media, '');
		assert.equal(meta.scheme, '');

		meta.name = 'viewport';
		meta.content = 'width=device-width, initial-scale=1';
		meta.httpEquiv = 'content-type';
		meta.media = '(prefers-color-scheme: dark)';
		meta.scheme = 'ISBN';

		assert.equal(meta.getAttribute('name'), 'viewport');
		assert.equal(
			meta.getAttribute('content'),
			'width=device-width, initial-scale=1',
		);
		assert.equal(meta.getAttribute('http-equiv'), 'content-type');
		assert.equal(meta.getAttribute('media'), '(prefers-color-scheme: dark)');
		assert.equal(meta.getAttribute('scheme'), 'ISBN');

		assert.equal(meta.name, 'viewport');
		assert.equal(meta.content, 'width=device-width, initial-scale=1');
		assert.equal(meta.httpEquiv, 'content-type');
		assert.equal(meta.media, '(prefers-color-scheme: dark)');
		assert.equal(meta.scheme, 'ISBN');

		meta.setAttribute('http-equiv', 'refresh');
		assert.equal(meta.httpEquiv, 'refresh');

		meta.removeAttribute('content');
		meta.removeAttribute('name');
		meta.removeAttribute('http-equiv');
		meta.removeAttribute('media');
		meta.removeAttribute('scheme');

		assert.equal(meta.content, '');
		assert.equal(meta.name, '');
		assert.equal(meta.httpEquiv, '');
		assert.equal(meta.media, '');
		assert.equal(meta.scheme, '');
	});

	test('decodes &quot; JSON inside <meta name="__I18N_DATA__"> and parses via JSON.parse(meta.content)', () => {
		const html =
			'<!doctype html><html><head>' +
			'<meta name="__I18N_DATA__" content="{&quot;locale&quot;:&quot;en-US&quot;,&quot;messages&quot;:{&quot;greeting&quot;:&quot;Welcome to Notion&quot;},&quot;count&quot;:42}">' +
			'<meta http-equiv="X-UA-Compatible" content="IE=edge" media="screen" scheme="RFC3066">' +
			'</head><body><div id="out"></div><script>' +
			'const i18nMeta = document.querySelector(\'meta[name="__I18N_DATA__"]\');' +
			'const parsed = JSON.parse(i18nMeta.content);' +
			'const equivMeta = document.querySelector(\'meta[http-equiv="X-UA-Compatible"]\');' +
			'document.getElementById("out").textContent = JSON.stringify({' +
			'  name: i18nMeta.name,' +
			'  content: i18nMeta.content,' +
			'  parsed,' +
			'  httpEquiv: equivMeta.httpEquiv,' +
			'  equivContent: equivMeta.content,' +
			'  media: equivMeta.media,' +
			'  scheme: equivMeta.scheme,' +
			'});' +
			'</script></body></html>';

		const runtime = new workerMod.VdomWorkerRuntime(() => {}, {
			useWireProtocol: false,
		});
		runtime.handleMessage({
			type: 'INIT',
			tabId: 'html-meta-i18n-test',
			url: 'https://www.notion.so/',
			viewportWidth: 1280,
			viewportHeight: 800,
			html,
		});

		const out = runtime.doc.getElementById('out');
		assert.ok(out, '#out must exist');
		const result = JSON.parse(out.textContent);
		assert.equal(result.name, '__I18N_DATA__');
		assert.equal(
			result.content,
			'{"locale":"en-US","messages":{"greeting":"Welcome to Notion"},"count":42}',
		);
		assert.deepEqual(result.parsed, {
			locale: 'en-US',
			messages: { greeting: 'Welcome to Notion' },
			count: 42,
		});
		assert.equal(result.httpEquiv, 'X-UA-Compatible');
		assert.equal(result.equivContent, 'IE=edge');
		assert.equal(result.media, 'screen');
		assert.equal(result.scheme, 'RFC3066');
	});

	test('exposes reflected HTMLMetaElement getters/setters inside WorkerDomBridge realm', () => {
		const html =
			'<!doctype html><html><head>' +
			'<meta name="__I18N_DATA__" content="{&quot;locale&quot;:&quot;en-US&quot;,&quot;ready&quot;:true}">' +
			'</head><body><div id="out"></div><script>' +
			'const meta = document.querySelector(\'meta[name="__I18N_DATA__"]\');' +
			'const data = JSON.parse(meta.content);' +
			'const created = document.createElement("meta");' +
			'created.httpEquiv = "content-language";' +
			'created.media = "all";' +
			'created.scheme = "URI";' +
			'created.content = "en";' +
			'created.name = "lang";' +
			'document.getElementById("out").textContent = JSON.stringify({' +
			'  isMeta: meta instanceof HTMLMetaElement,' +
			'  hasDesc: typeof Object.getOwnPropertyDescriptor(HTMLMetaElement.prototype, "content").get === "function",' +
			'  locale: data.locale,' +
			'  ready: data.ready,' +
			'  httpEquivAttr: created.getAttribute("http-equiv"),' +
			'  mediaAttr: created.getAttribute("media"),' +
			'  schemeAttr: created.getAttribute("scheme"),' +
			'  contentVal: created.content,' +
			'  nameVal: created.name,' +
			'});' +
			'</script></body></html>';

		const runtime = new workerMod.VdomWorkerRuntime(() => {}, {
			useWireProtocol: false,
		});
		runtime.handleMessage({
			type: 'INIT',
			tabId: 'html-meta-bridge-test',
			url: 'https://www.notion.so/',
			viewportWidth: 1280,
			viewportHeight: 800,
			html,
		});

		const out = runtime.doc.getElementById('out');
		assert.ok(out, '#out must exist');
		const result = JSON.parse(out.textContent);
		assert.deepEqual(result, {
			isMeta: true,
			hasDesc: true,
			locale: 'en-US',
			ready: true,
			httpEquivAttr: 'content-language',
			mediaAttr: 'all',
			schemeAttr: 'URI',
			contentVal: 'en',
			nameVal: 'lang',
		});
	});

	test('exports VirtualHTMLMetaElement directly from mdnHtmlElements', () => {
		assert.equal(typeof mdnMod.VirtualHTMLMetaElement, 'function');
		for (const prop of ['content', 'name', 'httpEquiv', 'media', 'scheme']) {
			const desc = Object.getOwnPropertyDescriptor(
				mdnMod.VirtualHTMLMetaElement.prototype,
				prop,
			);
			assert.equal(typeof desc?.get, 'function', `${prop} getter must exist`);
			assert.equal(typeof desc?.set, 'function', `${prop} setter must exist`);
		}
	});
});
