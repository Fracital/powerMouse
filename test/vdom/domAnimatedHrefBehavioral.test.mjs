import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleCombined() {
	const entry = `
		export { animatedHref } from './src/inject/dom/animatedHref.ts';
		export { default as StompURL } from './src/StompURL.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeElement({
	localName = 'animate',
	attrs = {},
	parent = null,
	root = {},
}) {
	const map = new Map(Object.entries(attrs));
	const og = new Map();
	return {
		localName,
		parentElement: parent,
		getRootNode: () => root,
		hasAttribute: (k) => map.has(k),
		getAttribute: (k) => (map.has(k) ? map.get(k) : null),
		setAttribute: (k, v) => map.set(k, v),
		setAttributeOG: (k, v) => og.set(k, v),
		_attrs: map,
		_og: og,
	};
}

function makeCtx(
	StompURL,
	{ baseHref = 'https://app.test/', routedLinks = [] } = {},
) {
	const animatedValues = new Map();
	const codec = { encode: (s) => s, decode: (s) => s };
	const base = new StompURL(baseHref, codec, '/stomp/k1/');
	return {
		moduleClient: {
			linkRoute: (u) => {
				const out = `/stomp/k1/link/${encodeURIComponent(u.url.href)}`;
				routedLinks.push(u.url.href);
				return out;
			},
		},
		pageURL: (value) => new StompURL(new URL(value, baseHref), base),
		animatedValues,
		xlinkName: () => 'xlink:href',
		ANIMATED: ['from', 'to', 'values'],
	};
}

test('animatedHref routes link targets via linkRoute and records values list mappings', async () => {
	const { animatedHref, StompURL } = await bundleCombined();
	const anchorTarget = { localName: 'a' };
	const root = {
		getElementById: (id) => (id === 'lnk' ? anchorTarget : null),
	};
	const el = makeElement({
		attrs: {
			href: '#lnk',
			from: 'page1.html',
			to: '#same',
			values: 'a.html;#frag; ;javascript:alert(1)',
		},
		root,
	});
	const ctx = makeCtx(StompURL);
	animatedHref(el, ctx);

	assert.equal(el._og.get('from'), 'page1.html');
	assert.equal(
		el._attrs.get('from'),
		'/stomp/k1/link/https%3A%2F%2Fapp.test%2Fpage1.html',
	);
	// Fragment-only `to` is left unchanged.
	assert.equal(el._og.has('to'), false);
	assert.equal(el._attrs.get('to'), '#same');

	const parts = el._attrs.get('values').split(';');
	assert.equal(parts.length, 4);
	assert.equal(parts[0], '/stomp/k1/link/https%3A%2F%2Fapp.test%2Fa.html');
	assert.equal(parts[1], '#frag');
	assert.equal(parts[2], ' ');
	assert.equal(parts[3], '/stomp/k1/link/javascript%3Aalert(1)');
	assert.equal(ctx.animatedValues.get(parts[0]), 'a.html');
	assert.equal(ctx.animatedValues.get(parts[3]), 'javascript:alert(1)');
});

test('animatedHref falls back to parentElement and routes non-link targets with routeBinary', async () => {
	const { animatedHref, StompURL } = await bundleCombined();
	const routedLinks = [];
	const el = makeElement({
		attrs: {
			from: 'img.png',
			to: 'javascript:void(0)',
		},
		parent: { localName: 'image' },
	});
	const ctx = makeCtx(StompURL, { routedLinks });
	animatedHref(el, ctx);

	assert.equal(el._og.get('from'), 'img.png');
	assert.ok(el._attrs.get('from').includes('/binary/'));
	assert.equal(el._attrs.get('to'), '/stomp/k1/link/javascript%3Avoid(0)');
	assert.deepEqual(routedLinks, ['javascript:void(0)']);
});
