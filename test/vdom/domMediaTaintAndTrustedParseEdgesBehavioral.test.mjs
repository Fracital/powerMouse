import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTrustedParse() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { default as TrustedParseModule } from './src/inject/dom/modules/TrustedParse';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'stubs',
				setup(build) {
					build.onResolve({ filter: /inject\/Module$/ }, () => ({
						path: 'Module',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'Proxy',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module:
								'export default class Module { constructor(c) { this.client = c; } }',
							Proxy: 'export default class ProxyModule {}',
						};
						return { loader: 'js', contents: defs[args.path] };
					});
				},
			},
		],
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeProxyModule() {
	return {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};
}

test('TrustedParseModule defers hooking until untrusted() chains when ttActive is false', async () => {
	const { TrustedParseModule } = await loadTrustedParse();
	const proxyModule = makeProxyModule();

	let beforeCalls = 0;
	const origParse = (s) => `doc:${s}`;
	const origFromString = function (s, mime) {
		return `parser:${s}:${mime}`;
	};
	class FakeDocument {}
	FakeDocument.parseHTMLUnsafe = origParse;
	class FakeDOMParser {}
	FakeDOMParser.prototype.parseFromString = origFromString;

	const client = {
		scriptFacts: { ttActive: false },
		global: { Document: FakeDocument, DOMParser: FakeDOMParser },
		getModule: () => proxyModule,
		trustedTypesRequired: () => false,
		trustedValue: (v) => v,
		untrusted() {
			beforeCalls++;
			client.scriptFacts.ttActive = true;
		},
	};

	new TrustedParseModule(client).apply();
	assert.equal(FakeDocument.parseHTMLUnsafe, origParse);
	assert.equal(FakeDOMParser.prototype.parseFromString, origFromString);

	client.untrusted();
	assert.equal(beforeCalls, 1);
	assert.notEqual(FakeDocument.parseHTMLUnsafe, origParse);
	assert.notEqual(FakeDOMParser.prototype.parseFromString, origFromString);
	assert.equal(FakeDocument.parseHTMLUnsafe('<p>hi</p>'), 'doc:<p>hi</p>');
	assert.equal(
		new FakeDOMParser().parseFromString('<a/>', 'text/html'),
		'parser:<a/>:text/html',
	);
});

test('TrustedParseModule enforces trustedValue refusal and applies obfuscateHTMLTags', async () => {
	const { TrustedParseModule } = await loadTrustedParse();
	const proxyModule = makeProxyModule();

	const nativeCalls = [];
	const tvCalls = [];
	class FakeDocument {}
	FakeDocument.parseHTMLUnsafe = (s) => {
		nativeCalls.push({ fn: 'parseHTMLUnsafe', s });
		return `ok:${s}`;
	};
	class FakeDOMParser {}
	FakeDOMParser.prototype.parseFromString = function (s, mime) {
		nativeCalls.push({ fn: 'parseFromString', s, mime });
		return `ok:${s}:${mime}`;
	};

	let required = true;
	let refuse = true;
	const client = {
		scriptFacts: { ttActive: true },
		global: { Document: FakeDocument, DOMParser: FakeDOMParser },
		getModule: () => proxyModule,
		trustedTypesRequired: () => required,
		trustedValue(val, type, sink) {
			tvCalls.push({ val, type, sink });
			return refuse ? null : val;
		},
		obfuscateHTMLTags: (html) => html.replaceAll('div', 'x-div'),
	};

	new TrustedParseModule(client).apply();

	// Refused by Trusted Types returns undefined without calling native sink.
	assert.equal(FakeDocument.parseHTMLUnsafe('<div>1</div>'), undefined);
	assert.equal(
		new FakeDOMParser().parseFromString('<div>2</div>', 'text/html'),
		undefined,
	);
	assert.equal(nativeCalls.length, 0);
	assert.deepEqual(tvCalls, [
		{
			val: '<div>1</div>',
			type: 'TrustedHTML',
			sink: 'Document parseHTMLUnsafe',
		},
		{
			val: '<div>2</div>',
			type: 'TrustedHTML',
			sink: 'DOMParser parseFromString',
		},
	]);

	// Allowed under TT applies obfuscateHTMLTags.
	refuse = false;
	assert.equal(
		FakeDocument.parseHTMLUnsafe('<div>ok</div>'),
		'ok:<x-div>ok</x-div>',
	);
	assert.equal(
		new FakeDOMParser().parseFromString('<div>ok</div>', 'text/html'),
		'ok:<x-div>ok</x-div>:text/html',
	);

	// TT not required still obfuscates string inputs and passes non-strings through.
	required = false;
	const beforeTv = tvCalls.length;
	assert.equal(
		FakeDocument.parseHTMLUnsafe('<div>plain</div>'),
		'ok:<x-div>plain</x-div>',
	);
	assert.equal(FakeDocument.parseHTMLUnsafe(123), 'ok:123');
	assert.equal(tvCalls.length, beforeTv);
});
