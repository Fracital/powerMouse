import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadTokenizer() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/dom/writeTokenizer.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { completeLength } = await loadTokenizer();

describe('inject/dom/writeTokenizer completeLength fast scan', () => {
	test('handles complete/incomplete quoted attrs, non-raw tags, raw tags, and escaped scripts', () => {
		const attrs = `<div data-big="${'x'.repeat(200)}" title='single'>ok</div>`;
		assert.equal(completeLength(attrs), attrs.length);

		const openAttr = `<p>hi</p><a href="https://example.com/${'a'.repeat(100)}`;
		assert.equal(completeLength(openAttr), '<p>hi</p>'.length);

		const script =
			'<script><!-- <script>var x=1;</script> --></script><div>end</div>';
		assert.equal(completeLength(script), script.length);

		const openScript = '<span>a</span><SCRIPT>const x = 1;';
		assert.equal(completeLength(openScript), '<span>a</span>'.length);

		const plaintext = '<b>hi</b><plaintext>rest';
		assert.equal(completeLength(plaintext), '<b>hi</b>'.length);

		const split = '<div>ok</div><sty';
		assert.equal(completeLength(split), '<div>ok</div>'.length);

		const comment = 'ok<!-- a --><!--->';
		assert.equal(completeLength(comment), comment.length);

		const openComment = 'ok<!-- unclosed';
		assert.equal(completeLength(openComment), 2);
	});
});
