import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadBlocker() {
	const result = await esbuild.build({
		entryPoints: ['src/server/blocker.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('scriptletKey preserves exact UTF-16 sort order for single, sorted, duplicate, and unsorted lines', async () => {
	const { scriptletKey } = await loadBlocker();
	assert.equal(scriptletKey(''), '');
	assert.equal(scriptletKey('onlyOne();'), 'onlyOne();');
	assert.equal(scriptletKey('a();\nb();\nc();'), 'a();\nb();\nc();');
	assert.equal(scriptletKey('c();\na();\nb();'), 'a();\nb();\nc();');
	assert.equal(scriptletKey('b();\nb();\na();'), 'a();\nb();\nb();');
	const mixed = 'z;\nB;\na;\nA;\n';
	assert.equal(scriptletKey(mixed), mixed.split('\n').sort().join('\n'));
});

test('Blocker #scripts cache uses 1/8 single-iterator FIFO batch eviction', () => {
	const src = fs.readFileSync('src/server/blocker.ts', 'utf8');
	assert.match(
		src,
		/if \(this\.#scripts\.size >= SCRIPT_MEMO\)\s*\{\s*let drop = SCRIPT_MEMO >> 3;\s*for \(const k of this\.#scripts\.keys\(\)\)\s*\{\s*this\.#scripts\.delete\(k\);\s*if \(--drop === 0\) break;\s*\}\s*\}/,
	);
	assert.equal(src.includes('this.#scripts.keys().next().value'), false);
});
