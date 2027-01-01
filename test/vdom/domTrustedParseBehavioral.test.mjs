import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTrustedParse() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { default as TrustedParseModule } from './src/inject/dom/modules/TrustedParse.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-trusted-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/Module$/ }, () => ({
						path: 'stub:Module',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/modules\/Proxy$/ }, () => ({
						path: 'stub:Proxy',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /^stub:Module$/, namespace: 'stub' }, () => ({
						contents: `export default class Module { constructor(client) { this.client = client; } }`,
						loader: 'js',
					}));
					build.onLoad({ filter: /^stub:Proxy$/, namespace: 'stub' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('TrustedParseModule defers install until untrusted(), enforces TrustedHTML sinks, and obfuscates HTML tags', async () => {
	const { TrustedParseModule } = await loadTrustedParse();

	const parseCalls = [];
	const trustedCalls = [];
	class Document {
		static parseHTMLUnsafe(html) {
			parseCalls.push(['Document.parseHTMLUnsafe', html]);
			return `unsafe:${html}`;
		}
	}
	class DOMParser {
		parseFromString(html, mime) {
			parseCalls.push(['DOMParser.parseFromString', html, mime]);
			return `parsed:${html}:${mime}`;
		}
	}

	let required = false;
	const client = {
		scriptFacts: { ttActive: false },
		untrusted: null,
		trustedTypesRequired: () => required,
		trustedValue(val, type, sink) {
			trustedCalls.push([val, type, sink]);
			if (val === 'BLOCK') return null;
			return `TRUSTED:${val}`;
		},
		obfuscateHTMLTags: (html) => `OBF(${html})`,
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: { Document, DOMParser },
	};

	const mod = new TrustedParseModule(client);
	mod.apply();
	// Before untrusted() fires, native methods remain unhooked.
	assert.equal(Document.parseHTMLUnsafe('<b>raw</b>'), 'unsafe:<b>raw</b>');
	assert.equal(typeof client.untrusted, 'function');

	// Activate hooks via client.untrusted().
	client.scriptFacts.ttActive = true;
	client.untrusted();

	// Without required Trusted Types, strings still pass through obfuscateHTMLTags.
	assert.equal(
		Document.parseHTMLUnsafe('<div>hi</div>'),
		'unsafe:OBF(<div>hi</div>)',
	);
	assert.equal(
		new DOMParser().parseFromString('<p>ok</p>', 'text/html'),
		'parsed:OBF(<p>ok</p>):text/html',
	);
	assert.equal(trustedCalls.length, 0);

	// With required Trusted Types, checks sink name and short-circuits null verdict.
	required = true;
	assert.equal(
		Document.parseHTMLUnsafe('<span>x</span>'),
		'unsafe:OBF(TRUSTED:<span>x</span>)',
	);
	assert.deepEqual(trustedCalls[0], [
		'<span>x</span>',
		'TrustedHTML',
		'Document parseHTMLUnsafe',
	]);
	assert.equal(
		new DOMParser().parseFromString('BLOCK', 'text/html'),
		undefined,
	);
	assert.deepEqual(trustedCalls[1], [
		'BLOCK',
		'TrustedHTML',
		'DOMParser parseFromString',
	]);
});
