import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadXhrParse() {
	const outDir = join(tmpdir(), `stomp-xhr-parse-${process.pid}-${Date.now()}`);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'xhrParse.mjs');
	await esbuild.build({
		entryPoints: ['src/inject/dom/xhrParse.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		external: ['stomp:*'],
		plugins: [
			{
				name: 'stub-dom-deps',
				setup(build) {
					build.onResolve(
						{ filter: /modules\/DOMAttributes$|^\.\.\/trusted$/ },
						(args) => ({ path: args.path, namespace: 'stub' }),
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path.includes('trusted')) {
							return { contents: 'export const trustedHTML = (s) => s;' };
						}
						return { contents: 'export default class DOMAttributesModule {}' };
					});
				},
			},
		],
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeHarness({
	refused = false,
	uncontrolled = false,
	parserError = false,
} = {}) {
	const xhrCalls = [];
	const parsedCalls = [];
	class FakeXHR {
		constructor() {
			this.opened = null;
			this.responseType = '';
			this.listeners = new Map();
			this.response = { kind: 'document' };
			this.responseXML = { kind: 'xml' };
			xhrCalls.push(this);
		}
	}
	class FakeDOMParser {}
	const realm = {
		client: {
			browserRefuses: () => refused,
			getModule: () => (uncontrolled ? { uncontrolled: () => true } : null),
			originOf: () => 'https://proxy.test',
			directory: '/stomp/',
			global: { location: {} },
		},
		RealmXHR: FakeXHR,
		realmOpen(method, url, asyncFlag) {
			this.opened = { method, url, asyncFlag };
		},
		realmSend(body) {
			this.sent = body;
			const fn = this.listeners.get('loadend');
			if (fn) fn();
		},
		realmSetType(type) {
			this.responseType = type;
		},
		realmResponse() {
			return this.response;
		},
		realmResponseXML() {
			return this.responseXML;
		},
		realmListen(type, fn) {
			this.listeners.set(type, fn);
		},
		realmBtoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
		toBase64: undefined,
		RealmDOMParser: FakeDOMParser,
		realmParse(text, type) {
			parsedCalls.push({ text, type });
			return { kind: 'domparser', type, text };
		},
		realmQuery: () => (parserError ? {} : null),
	};
	return { realm, xhrCalls, parsedCalls };
}

test('xhrParse responseParser handles data: URLs, CSP echo POST fallback, and DOMParser sync fallback (W856)', async () => {
	const { mod, cleanup } = await loadXhrParse();
	try {
		const { responseParser } = mod;
		const xmlBytes = new TextEncoder().encode('<root>ok</root>').buffer;

		// 1. Default data: URL path (async XML response)
		{
			const { realm, xhrCalls } = makeHarness({ refused: false });
			const parse = responseParser(realm);
			let got = null;
			parse(xmlBytes, 'application/xml', 'utf-8', false, false, (doc) => {
				got = doc;
			});
			assert.equal(xhrCalls.length, 1);
			assert.equal(xhrCalls[0].opened.method, 'GET');
			assert.ok(
				xhrCalls[0].opened.url.startsWith(
					'data:application/xml;charset=utf-8;base64,',
				),
			);
			assert.deepEqual(got, { kind: 'xml' });
		}

		// 2. Bad charset token omitted from data: URL
		{
			const { realm, xhrCalls } = makeHarness({ refused: false });
			const parse = responseParser(realm);
			parse(xmlBytes, 'text/html', 'utf-8;bad', true, true, () => {});
			assert.equal(
				xhrCalls[0].opened.url.startsWith('data:text/html;base64,'),
				true,
			);
			assert.equal(xhrCalls[0].responseType, 'document');
		}

		// 3. Refused data: CSP -> POST to echo route
		{
			const { realm, xhrCalls } = makeHarness({ refused: true });
			const parse = responseParser(realm);
			parse(xmlBytes, 'text/html', 'utf-8', true, false, () => {});
			assert.equal(xhrCalls.length, 1);
			assert.equal(xhrCalls[0].opened.method, 'POST');
			assert.ok(xhrCalls[0].opened.url.startsWith('https://proxy.test/stomp/'));
			assert.equal(xhrCalls[0].sent, xmlBytes);
		}

		// 4. Refused + sync -> DOMParser fallback (and parsererror -> null)
		{
			const { realm, parsedCalls, xhrCalls } = makeHarness({
				refused: true,
				parserError: false,
			});
			const parse = responseParser(realm);
			let got = null;
			parse(xmlBytes, 'text/xml', 'utf-8', false, true, (doc) => {
				got = doc;
			});
			assert.equal(xhrCalls.length, 0);
			assert.equal(parsedCalls.length, 1);
			assert.equal(parsedCalls[0].type, 'text/xml');
			assert.equal(got.kind, 'domparser');

			const errHarness = makeHarness({ refused: true, parserError: true });
			let errGot = 'unset';
			responseParser(errHarness.realm)(
				xmlBytes,
				'text/xml',
				'utf-8',
				false,
				true,
				(doc) => {
					errGot = doc;
				},
			);
			assert.equal(errGot, null);
		}
	} finally {
		cleanup();
	}
});
