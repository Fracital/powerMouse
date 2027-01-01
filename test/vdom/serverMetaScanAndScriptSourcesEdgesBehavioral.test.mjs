import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export { collectMetaTags, metaAttr } from './src/server/metaScan.ts';
		export {
			LAZY_SOURCE_MIN_BYTES,
			SOURCE_ROUTE,
			storeScriptSource,
			matchScriptSourceSlice,
			matchScriptSource,
		} from './src/server/scriptSources.ts';
	`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-metascan-scriptsrc.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('metaScan: collectMetaTags skips comments/raw-text/quotes and metaAttr reads first match', async () => {
	const { collectMetaTags, metaAttr } = await loadModules();

	assert.deepEqual(collectMetaTags(''), []);
	assert.deepEqual(collectMetaTags('<div>no meta here</div>'), []);

	const html = [
		'<!-- <meta name="commented" content="1"> -->',
		'<meta charset="utf-8">',
		'<style>.a::before{content:"<meta name=instyle>"}</style>',
		'<script>const s = "<meta name=inscript>";</script>',
		'<title><meta name="intitle"></title>',
		'<textarea><meta name="intextarea"></textarea>',
		'<div data-x="> <meta name=inattr>"><META http-equiv="refresh" content="5;url=x>y" /></div>',
		'<metax name="notmeta">',
		'<meta name=unquoted content=first content=second>',
	].join('');

	const tags = collectMetaTags(html);
	assert.equal(tags.length, 3);
	assert.equal(metaAttr(tags[0], 'charset'), 'utf-8');
	assert.equal(metaAttr(tags[1], 'http-equiv'), 'refresh');
	assert.equal(metaAttr(tags[1], 'content'), '5;url=x>y');
	assert.equal(metaAttr(tags[2], 'name'), 'unquoted');
	assert.equal(metaAttr(tags[2], 'content'), 'first');
	assert.equal(metaAttr(tags[2], 'missing'), null);
	// Quoted attribute text does not spoof another attribute
	assert.equal(
		metaAttr('<meta data-a="content=fake" content="real">', 'content'),
		'real',
	);
});

test('scriptSources: key validation, memory store, slice bounds, and Cache API fallback', async () => {
	const {
		LAZY_SOURCE_MIN_BYTES,
		SOURCE_ROUTE,
		storeScriptSource,
		matchScriptSourceSlice,
		matchScriptSource,
	} = await loadModules();

	assert.equal(LAZY_SOURCE_MIN_BYTES, 64 * 1024);
	assert.equal(SOURCE_ROUTE, 'fsrc/');

	// Invalid keys are ignored / return 404 or null
	storeScriptSource('short', new Blob(['x']));
	storeScriptSource('UPPERCASE', new Blob(['x']));
	assert.equal(await matchScriptSourceSlice('short'), null);
	assert.equal((await matchScriptSource('UPPERCASE')).status, 404);

	// Valid 9-char base36 key stored in memory
	const key = 'abc123xyz';
	storeScriptSource(key, new Blob(['0123456789abcdef']));
	assert.equal(await matchScriptSourceSlice(key), '0123456789abcdef');
	assert.equal(await matchScriptSourceSlice(key, 2, 6), '2345');

	// Out-of-bounds / non-finite / reversed slices return null
	assert.equal(await matchScriptSourceSlice(key, -1, 4), null);
	assert.equal(await matchScriptSourceSlice(key, 5, 2), null);
	assert.equal(await matchScriptSourceSlice(key, 0, 999), null);
	assert.equal(await matchScriptSourceSlice(key, Number.NaN, 4), null);

	const res = await matchScriptSource(key);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	assert.equal(await res.text(), '0123456789abcdef');

	// Missing key returns null / 404
	assert.equal(await matchScriptSourceSlice('missing00'), null);
	assert.equal((await matchScriptSource('missing00')).status, 404);
});
