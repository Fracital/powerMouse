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
let mod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w24-amazon-proxy-'));
	const outFile = path.join(tmpDir, 'bundle.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { installWorkerDomGlobals, bindWorkerDomToRealm } from ${JSON.stringify(path.join(REPO_ROOT, 'src/vdom/WorkerDomBridge.ts'))};
				export { ScopedStyleEngine, scopeCSS, clearScopedCSSCache, getScopedCSSCacheStats } from ${JSON.stringify(path.join(REPO_ROOT, 'src/vdom/ScopedCSS.ts'))};
				export { VirtualDocument } from ${JSON.stringify(path.join(REPO_ROOT, 'src/vdom/VirtualDOM.ts'))};
				export { StompRealm } from ${JSON.stringify(path.join(REPO_ROOT, 'src/realm/StompRealm.ts'))};
			`,
			resolveDir: REPO_ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: outFile,
		logLevel: 'silent',
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('w24 amazon proxy audit and perf regressions', () => {
	test('WorkerDomBridge documentProxy and localStorage allow assigning Promise without falsish trap', () => {
		const doc = new mod.VirtualDocument({ url: 'https://www.amazon.com/' });
		const styleEngine = new mod.ScopedStyleEngine('w24-test');
		const target = {};
		const handle = mod.installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://www.amazon.com/',
			origin: 'https://www.amazon.com',
		});
		try {
			const marker = function CustomPromise() {};
			assert.doesNotThrow(() => {
				'use strict';
				target.document.Promise = marker;
			});
			assert.equal(doc.Promise, marker);
			assert.equal(typeof target.document.Promise, 'function');

			assert.doesNotThrow(() => {
				'use strict';
				target.localStorage.Promise = 'ok';
			});
			assert.equal(target.localStorage.getItem('Promise'), 'ok');
			assert.equal(target.localStorage.Promise, 'ok');
		} finally {
			handle.dispose();
		}
	});

	test('same-origin iframe contentWindow allows assigning Promise when writable and preserves invariant when locked', () => {
		const doc = new mod.VirtualDocument({ url: 'https://www.amazon.com/' });
		doc.parseHTML(
			'<!doctype html><html><body><iframe id="f"></iframe></body></html>',
		);
		const styleEngine = new mod.ScopedStyleEngine('w24-iframe');
		const target = { Promise };
		const handle = mod.installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://www.amazon.com/',
			origin: 'https://www.amazon.com',
		});
		try {
			const iframe = doc.getElementById('f');
			assert.ok(iframe);
			const cw = iframe.contentWindow;
			assert.ok(cw);
			const CustomPromise = function CustomPromise() {};
			assert.doesNotThrow(() => {
				'use strict';
				cw.Promise = CustomPromise;
			});
			assert.equal(cw.Promise, CustomPromise);

			// Locking Promise as non-writable (configurable) must still throw TypeError.
			Object.defineProperty(cw, 'Promise', {
				value: CustomPromise,
				writable: false,
				configurable: true,
			});
			assert.throws(() => {
				'use strict';
				cw.Promise = function OtherPromise() {};
			}, /trap returned falsish for property 'Promise'/);
		} finally {
			handle.dispose();
		}
	});

	test('StompRealm compartment allows assigning Promise when writable and rejects when non-writable', () => {
		const realm = new mod.StompRealm({ mode: 'compartment' });
		let g;
		realm.installGlobals((globalObject) => {
			g = globalObject;
		});
		const doc = new mod.VirtualDocument({ url: 'https://www.amazon.com/' });
		const styleEngine = new mod.ScopedStyleEngine('w24-realm');
		const handle = mod.bindWorkerDomToRealm(realm, {
			doc,
			styleEngine,
			url: 'https://www.amazon.com/',
			origin: 'https://www.amazon.com',
		});
		try {
			const CustomPromise = function CustomPromise() {};
			assert.doesNotThrow(() => {
				'use strict';
				g.Promise = CustomPromise;
			});
			assert.equal(g.Promise, CustomPromise);

			Object.defineProperty(g, 'Promise', {
				value: CustomPromise,
				writable: false,
				configurable: false,
			});
			assert.throws(() => {
				'use strict';
				g.Promise = function OtherPromise() {};
			}, TypeError);
		} finally {
			handle.dispose();
		}
	});

	test('BridgeStyleSheetList canonical ASCII index lookup handles valid and invalid keys', () => {
		const doc = new mod.VirtualDocument({ url: 'https://www.amazon.com/' });
		doc.parseHTML(
			'<!doctype html><html><head><style>body{color:red}</style><style>div{margin:0}</style></head><body></body></html>',
		);
		const styleEngine = new mod.ScopedStyleEngine('w24-sheets');
		const target = {};
		const handle = mod.installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://www.amazon.com/',
			origin: 'https://www.amazon.com',
		});
		try {
			const sheets = target.document.styleSheets;
			assert.equal(sheets.length, 2);
			assert.ok(sheets[0]);
			assert.ok(sheets['0']);
			assert.ok(sheets[1]);
			assert.equal(sheets['01'], undefined);
			assert.equal(sheets['-1'], undefined);
			assert.equal(sheets['2'], undefined);
			assert.equal('0' in sheets, true);
			assert.equal('01' in sheets, false);
		} finally {
			handle.dispose();
		}
	});

	test('ScopedCSS cache key template serialization distinguishes mediaEnv fields and hits on identical env', () => {
		mod.clearScopedCSSCache();
		const css = '@media (min-width: 600px) { .box { color: green; } }';
		const envA = {
			width: 1280,
			height: 720,
			colorScheme: 'light',
			mediaType: 'screen',
			dpr: 1,
		};
		const envB = {
			...envA,
			colorScheme: 'dark',
		};
		const r1 = mod.scopeCSS(css, {
			instanceId: 'w24-media',
			mediaEnv: envA,
		});
		const r2 = mod.scopeCSS(css, {
			instanceId: 'w24-media',
			mediaEnv: { ...envA },
		});
		const r3 = mod.scopeCSS(css, {
			instanceId: 'w24-media',
			mediaEnv: envB,
		});
		assert.equal(r1.css, r2.css);
		assert.equal(typeof r3.css, 'string');
		const stats = mod.getScopedCSSCacheStats();
		assert.equal(stats.hits, 1);
		assert.equal(stats.misses, 2);
		assert.equal(stats.entries, 2);
	});
});
