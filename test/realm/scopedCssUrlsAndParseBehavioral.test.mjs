import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				rewriteCssUrls,
				parseDeclarations,
				parseStylesheet,
			} from './src/vdom/ScopedCSS.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/ScopedCSS.ts URL rewriting and parsing behavioral', () => {
	test('rewriteCssUrls resolves relative URLs, custom resolvers, and leaves data/fragment URLs intact', async () => {
		const { rewriteCssUrls } = await loadScopedCss();

		assert.equal(
			rewriteCssUrls('url(img/logo.png)', 'https://app.example/css/site.css'),
			'url("https://app.example/css/img/logo.png")',
		);
		assert.equal(
			rewriteCssUrls(
				'url("./bg.png")',
				'https://app.example/a/',
				(raw) => `mapped:${raw}`,
			),
			'url("mapped:./bg.png")',
		);
		assert.equal(
			rewriteCssUrls('url("data:image/png;base64,AAAA")'),
			'url("data:image/png;base64,AAAA")',
		);
		assert.equal(rewriteCssUrls('url(#grad)'), 'url("#grad")');
		assert.equal(rewriteCssUrls('solid red'), 'solid red');
	});

	test('parseDeclarations and parseStylesheet parse comments, !important, quoted semicolons, and @media blocks', async () => {
		const { parseDeclarations, parseStylesheet } = await loadScopedCss();

		const decls = parseDeclarations(
			'color: red !important; content: "a;b"; margin: 0',
		);
		assert.deepEqual(decls, [
			{ property: 'color', value: 'red', important: true },
			{ property: 'content', value: '"a;b"', important: false },
			{ property: 'margin', value: '0', important: false },
		]);

		const rules = parseStylesheet(
			'.a { color: blue; } @media (min-width: 600px) { .b { padding: 4px; } }',
		);
		assert.equal(rules.length, 2);
		assert.equal(rules[0].type, 'style');
		assert.equal(rules[0].selectorText, '.a');
		assert.equal(rules[1].type, 'at-rule');
		assert.equal(rules[1].name, 'media');
		assert.equal(rules[1].block.length, 1);
		assert.equal(rules[1].block[0].selectorText, '.b');
	});
});
