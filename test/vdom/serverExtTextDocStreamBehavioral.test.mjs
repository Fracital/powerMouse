import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadTextDocument() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-text-doc-stream-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'textDocument.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/textDocument.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server extensions textDocument: textDocumentBody streams split UTF-8, escapes HTML, and handles cancel', async () => {
	const { mod, cleanup } = await loadTextDocument();
	try {
		// Split 4-byte emoji U+1F600 (F0 9F 98 80) across two chunks with HTML chars
		const full = new TextEncoder().encode('<a & b>😀');
		const part1 = full.slice(0, 9);
		const part2 = full.slice(9);
		const source = new ReadableStream({
			start(controller) {
				controller.enqueue(part1);
				controller.enqueue(part2);
				controller.close();
			},
		});

		const out = await new Response(
			mod.textDocumentBody(source, 'text/plain; charset=utf-8', 'text'),
		).text();
		assert.equal(out.includes('&lt;a &amp; b&gt;😀'), true);
		assert.equal(out.startsWith('<html><head>'), true);
		assert.equal(out.endsWith('</pre></body></html>'), true);

		// Cancel propagates to underlying reader and cancels source
		let cancelled = false;
		const endless = new ReadableStream({
			pull(controller) {
				controller.enqueue(new TextEncoder().encode('chunk'));
			},
			cancel() {
				cancelled = true;
			},
		});
		const stream = mod.textDocumentBody(endless, 'application/json', 'json');
		const reader = stream.getReader();
		await reader.read(); // head
		await reader.read(); // first chunk
		await reader.cancel('done');
		assert.equal(cancelled, true);
	} finally {
		cleanup();
	}
});
