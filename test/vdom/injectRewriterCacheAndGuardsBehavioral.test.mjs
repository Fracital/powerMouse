import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

if (typeof globalThis.XMLHttpRequest === 'undefined') {
	globalThis.XMLHttpRequest = class {
		open() {}
		send() {}
		overrideMimeType() {}
		get status() {
			return 0;
		}
		get responseText() {
			return '';
		}
		get response() {
			return null;
		}
		set responseType(_value) {}
	};
}

function stubRewriterLibPlugin() {
	return {
		name: 'stub-rewriter-lib',
		setup(build) {
			build.onResolve({ filter: /^stomp:rewriter-lib$/ }, () => ({
				path: 'stomp:rewriter-lib',
				namespace: 'stub-rewriter-lib',
			}));
			build.onLoad({ filter: /.*/, namespace: 'stub-rewriter-lib' }, () => ({
				contents: 'export default null;',
				loader: 'js',
			}));
		},
	};
}

async function loadRewriter() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					shareRewriter,
					modifyCSS,
					modifyJS,
					singleExpression,
					parsesAsScript,
					printExpression,
					getDomain,
					getPublicSuffix,
				} from './src/inject/rewriter.ts';
				export { default as StompURL } from './src/StompURL.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [stubRewriterLibPlugin()],
		define: {
			ownIterable: 'undefined',
		},
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

function makeFakeLib(overrides = {}) {
	const calls = { css: 0, js: 0 };
	const lib = {
		calls,
		needs: () => false,
		holds: () => true,
		adopt: () => true,
		count: () => 0,
		messages: () => '',
		error: () => '',
		keptCount: () => 0,
		keptKey: () => '',
		keptText: () => '',
		positions: () => '',
		css: (_ctx, source, kind) => {
			calls.css++;
			return `/*${kind}*/${source}`;
		},
		js: (_ctx, script) => {
			calls.js++;
			return `/*js*/${script}`;
		},
		singleExpression: () => true,
		parsesAsScript: () => true,
		print: () => 'expr',
		domain: () => 'example.com',
		publicSuffix: () => 'com',
		...overrides,
	};
	return lib;
}

function makeUrl(mod, href = 'https://example.com/page') {
	return new mod.StompURL(href, { type: 'plain', key: '' }, '/stomp/');
}

test('shareRewriter accepts only the first provider and modifyCSS memoizes by kind, context, and source', async () => {
	const mod = await loadRewriter();
	const lib = makeFakeLib();

	assert.equal(
		mod.shareRewriter(() => lib),
		true,
	);
	assert.equal(
		mod.shareRewriter(() => lib),
		false,
	);

	// Lazy context with no URL/import syntax skips the library entirely.
	const u1 = makeUrl(mod, 'https://example.com/a');
	const u2 = makeUrl(mod, 'https://example.com/b');
	assert.equal(
		mod.modifyCSS('color: red; padding: 4px', u1, 'declarationList'),
		'color: red; padding: 4px',
	);
	assert.equal(lib.calls.css, 0);

	// Same kind + context + source hits memo cache.
	const cssWithUrl = 'background: url(/bg.png)';
	assert.equal(
		mod.modifyCSS(cssWithUrl, u1, 'declarationList'),
		`/*declarationList*/${cssWithUrl}`,
	);
	assert.equal(
		mod.modifyCSS(cssWithUrl, u1, 'declarationList'),
		`/*declarationList*/${cssWithUrl}`,
	);
	assert.equal(lib.calls.css, 1);

	// Different kind misses cache.
	assert.equal(
		mod.modifyCSS(cssWithUrl, u1, 'stylesheet'),
		`/*stylesheet*/${cssWithUrl}`,
	);
	assert.equal(lib.calls.css, 2);

	// Different URL context misses cache.
	assert.equal(
		mod.modifyCSS(cssWithUrl, u2, 'declarationList'),
		`/*declarationList*/${cssWithUrl}`,
	);
	assert.equal(lib.calls.css, 3);
});

test('modifyCSS skips memo cache when library logs messages or entry exceeds 8 KiB', async () => {
	const mod = await loadRewriter();
	let logNext = true;
	const origWarn = console.warn;
	const warnings = [];
	console.warn = (msg) => warnings.push(msg);

	try {
		const lib = makeFakeLib({
			messages: () => {
				if (!logNext) return '';
				return JSON.stringify([['warn', 'css warning']]);
			},
		});
		mod.shareRewriter(() => lib);

		const u = makeUrl(mod);
		const css = 'background: url(/one.png)';
		mod.modifyCSS(css, u, 'stylesheet');
		assert.equal(lib.calls.css, 1);
		assert.deepEqual(warnings, ['css warning']);

		// Because first call logged, it was not cached.
		logNext = false;
		mod.modifyCSS(css, u, 'stylesheet');
		assert.equal(lib.calls.css, 2);

		// Large output (> 8192 chars) is not cached.
		const big = `background: url(/big.png); /*${'x'.repeat(8300)}*/`;
		mod.modifyCSS(big, u, 'stylesheet');
		mod.modifyCSS(big, u, 'stylesheet');
		assert.equal(lib.calls.css, 4);
	} finally {
		console.warn = origWarn;
	}
});

test('rewriter wrappers validate returned types and propagate library errors', async () => {
	const mod = await loadRewriter();
	const lib = makeFakeLib({
		js: () => null,
		error: () => 'boom',
		singleExpression: () => 'not-bool',
		parsesAsScript: () => 123,
		print: () => null,
		domain: () => 42,
		publicSuffix: () => null,
	});
	mod.shareRewriter(() => lib);

	const u = makeUrl(mod);
	assert.throws(() => mod.modifyJS('1+1', u, {}), /boom/);
	assert.throws(() => mod.singleExpression('1'), TypeError);
	assert.throws(() => mod.parsesAsScript('1'), TypeError);
	assert.equal(mod.printExpression('1', 'callee'), null);
	assert.throws(() => mod.getDomain('example.com'), TypeError);
	assert.equal(mod.getPublicSuffix('localhost'), null);
});
