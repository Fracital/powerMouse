import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCssUrls() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { rewriteCSSValueURLs } from './src/cssURLs';
				export { default as StompURL } from './src/StompURL';
				export { Base64Codec } from './src/Codecs';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('rewriteCSSValueURLs fast guard preserves parity across plain, u-containing, url(), and escaped \\u values', async () => {
	const { rewriteCSSValueURLs, StompURL, Base64Codec } = await loadCssUrls();
	const base = StompURL.of(
		new URL('https://example.com/dir/page.html'),
		new Base64Codec(),
		'/stomp/',
	);

	// Values without url( or backslash must return unchanged
	for (const untouched of [
		'',
		'12px solid #ff00aa',
		'calc(100% - 20px) blur(4px) hue-rotate(90deg)',
		'linear-gradient(to right, rgba(1,2,3,0.5), rgba(4,5,6,0.9))',
		'image-set("https://example.com/a.png" 1x)',
	]) {
		assert.equal(rewriteCSSValueURLs(untouched, base), untouched);
	}

	// Standard, uppercase, and CSS-escaped url() must all rewrite
	for (const input of [
		'url("https://example.com/a.png")',
		'URL("https://example.com/a.png")',
		'\\75rl("https://example.com/a.png")',
		'u\\72l("https://example.com/a.png")',
	]) {
		const out = rewriteCSSValueURLs(input, base);
		assert.notEqual(out, input, `expected rewrite for ${input}`);
		assert.ok(
			out.includes('/stomp/binary/'),
			`expected /stomp/binary/ in ${out}`,
		);
	}
});
