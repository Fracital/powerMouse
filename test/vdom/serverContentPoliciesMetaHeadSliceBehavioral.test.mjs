import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadContentPolicies() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { metaPolicies } from './src/server/contentPolicies.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	const mod = await import(url);
	return mod.metaPolicies;
}

test('metaPolicies slices at body tag before testing META_CSP_HINT_RE', async () => {
	const metaPolicies = await loadContentPolicies();

	assert.deepEqual(metaPolicies(''), []);
	assert.deepEqual(
		metaPolicies('<html><head><title>ok</title></head><body>hi</body></html>'),
		[],
	);

	// CSP meta inside <body> (even after a large payload) must be ignored.
	const inBody =
		'<html><head><title>ok</title></head><body>' +
		'x'.repeat(64 * 1024) +
		'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">' +
		'</body></html>';
	assert.deepEqual(metaPolicies(inBody), []);
});

test('metaPolicies parses multiple head CSP meta tags and decodes numeric entities', async () => {
	const metaPolicies = await loadContentPolicies();

	const markup = [
		'<html><head>',
		'<meta http-equiv="refresh" content="5">',
		'<meta http-equiv="Content-Security-Policy" content="default-src &#x27;self&#39;">',
		"<meta http-equiv='content-security-policy' content='img-src https://cdn.example'>",
		'</head><body>',
		'<meta http-equiv="Content-Security-Policy" content="script-src \'none\'">',
		'</body></html>',
	].join('');

	const policies = metaPolicies(markup);
	assert.equal(policies.length, 2);
	assert.equal(policies[0].source, 'meta');
	assert.equal(policies[0].disposition, 'enforce');
	assert.deepEqual(policies[0].directives.get('default-src'), ["'self'"]);
	assert.deepEqual(policies[1].directives.get('img-src'), [
		'https://cdn.example',
	]);
});
