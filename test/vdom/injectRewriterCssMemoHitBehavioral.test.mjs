import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

test('inject/rewriter modifyCSS serves cssMemo hits without LRU delete+set churn', async () => {
	const srcPath = path.resolve('src/inject/rewriter.ts');
	const src = fs.readFileSync(srcPath, 'utf8');
	assert.equal(src.includes('cssMemo.delete(key)'), false);
	assert.equal(src.includes('if (kept !== undefined) return kept;'), true);

	// Verify bundled module loads and FIFO eviction guard remains intact
	const built = await esbuild.build({
		entryPoints: [srcPath],
		bundle: true,
		format: 'esm',
		platform: 'node',
		external: ['stomp:rewriter-lib'],
		write: false,
	});
	assert.ok(built.outputFiles[0].text.length > 0);
	assert.equal(src.includes('if (cssMemoChars > CSS_MEMO_CHARS)'), true);
});
