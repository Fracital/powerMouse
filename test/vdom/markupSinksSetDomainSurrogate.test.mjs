import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMarkupSinks() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/dom/markupSinks.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-dom-deps',
				setup(build) {
					build.onResolve({ filter: /.*/ }, (args) => {
						if (args.kind === 'entry-point') return undefined;
						return { path: args.path, namespace: 'stub' };
					});
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
export default function () { return {}; }
export const routeHTML = () => '';
export const usePrototype = () => {};
export const unrouteCSS = (x) => x;
export const withStack = (err) => err;
export const getPublicSuffix = () => 'com';
export const trustedHTML = (x) => x;
export const inertDocumentOf = () => ({});
export const isHTMLTemplate = () => false;
export const isScriptElement = () => false;
export const releaseMarkup = () => {};
export const CustomElement = {};
export const stylesheetPIs = () => ({ fold: (x) => x });
`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).markupSinks;
}

test('markupSinks setDomain throws SecurityError instead of URIError on lone surrogate', async () => {
	const markupSinks = await loadMarkupSinks();
	const client = {
		global: globalThis,
		sandboxFlags: null,
		documentDomain: null,
		url: { url: new URL('https://sub.example.com/') },
		siteKeyed: false,
		setDocumentDomain() {},
	};
	const proto = {
		get nodeType() {
			return 0;
		},
		get ownerDocument() {
			return null;
		},
		get shadowRoot() {
			return null;
		},
	};
	const sinks = markupSinks({
		hooks: {},
		markup: {
			client,
			nativeNode: proto,
			nativeElement: proto,
		},
		domainGet() {
			return 'sub.example.com';
		},
	});
	assert.throws(
		() => sinks.setDomain({}, ['\uD800']),
		(err) => err instanceof DOMException && err.name === 'SecurityError',
	);
});
