import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { rewriteCssUrls } = await loadModule('src/vdom/ScopedCSS.ts');

describe('src/vdom/ScopedCSS rewriteCssUrls and defaultResolveUrl fast path', () => {
	test('rewrites root-relative, dot-segment, protocol-relative, fragment, unsafe, and image-set URLs', () => {
		const base = 'https://example.com/dir/style.css';
		assert.equal(
			rewriteCssUrls('background: url(/img/a.png)', base),
			'background: url("https://example.com/img/a.png")',
		);
		assert.equal(
			rewriteCssUrls('background: url(/)', base),
			'background: url("https://example.com/")',
		);
		// Dot segments fall back to URL resolution.
		assert.equal(
			rewriteCssUrls('background: url(/a/../b.png)', base),
			'background: url("https://example.com/b.png")',
		);
		// Protocol-relative URL resolves against base scheme.
		assert.equal(
			rewriteCssUrls('background: url(//cdn.example/x.png)', base),
			'background: url("https://cdn.example/x.png")',
		);
		// Fragment and safe data/blob URLs stay intact.
		assert.equal(
			rewriteCssUrls('fill: url(#grad)', base),
			'fill: url("#grad")',
		);
		assert.equal(
			rewriteCssUrls('background: url(javascript:alert(1))', base),
			'background: url("data:,")',
		);
		// Strings containing url() are never rewritten.
		assert.equal(
			rewriteCssUrls('content: "url(/ignored.png)"', base),
			'content: "url(/ignored.png)"',
		);
		// image-set() and -webkit-image-set() are rewritten properly.
		assert.equal(
			rewriteCssUrls(
				'background: image-set(url(/a.png) 1x, "/b.png" 2x)',
				base,
			),
			'background: image-set(url("https://example.com/a.png") 1x, "https://example.com/b.png" 2x)',
		);
		assert.equal(
			rewriteCssUrls('background: -webkit-image-set(url(/c.png) 1x)', base),
			'background: -webkit-image-set(url("https://example.com/c.png") 1x)',
		);
	});
});
