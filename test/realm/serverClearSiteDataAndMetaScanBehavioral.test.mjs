import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('clearSiteData siteDataTypes accepts only quoted string tokens', () => {
	const { siteDataTypes } = loadTs('src/server/clearSiteData.ts');

	assert.deepEqual([...siteDataTypes(null)], []);
	assert.deepEqual([...siteDataTypes('')], []);
	assert.deepEqual(
		[...siteDataTypes('  "cookies" , cache , "storage", "*" , "a"b" ')],
		['cookies', 'storage', '*'],
	);
});

test('metaScan collectMetaTags skips comments/rawtext and keeps real meta tags', () => {
	const { collectMetaTags } = loadTs('src/server/metaScan.ts');

	assert.deepEqual(collectMetaTags(''), []);
	assert.deepEqual(collectMetaTags('<div>no meta here</div>'), []);

	const html = [
		'<!-- <meta name="commented"> -->',
		'<script><meta name="in-script"></script>',
		'<style><meta name="in-style"></style>',
		'<title><meta name="in-title"></title>',
		'<textarea><meta name="in-textarea"></textarea>',
		'<META name="upper" content="a>b">',
		'<meta charset="utf-8"/>',
		'<div>trailing markup without meta</div>',
	].join('\n');

	assert.deepEqual(collectMetaTags(html), [
		'<META name="upper" content="a>b">',
		'<meta charset="utf-8"/>',
	]);
});
