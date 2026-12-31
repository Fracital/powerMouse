import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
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

test('server extensions textDocument: textDocumentKind and textDocumentBody', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/textDocument.ts',
		'textDocument',
	);
	try {
		assert.equal(mod.textDocumentKind('application/json'), 'json');
		assert.equal(mod.textDocumentKind('text/json'), 'json');
		assert.equal(mod.textDocumentKind('application/ld+json'), 'json');
		assert.equal(mod.textDocumentKind('text/javascript'), 'text');
		assert.equal(mod.textDocumentKind('application/javascript'), 'text');
		assert.equal(mod.textDocumentKind('text/plain'), 'text');
		assert.equal(mod.textDocumentKind('text/html'), null);
		assert.equal(mod.textDocumentKind('text/xml'), null);
		assert.equal(mod.textDocumentKind('text/csv'), null);
		assert.equal(mod.textDocumentKind('text/tab-separated-values'), null);
		assert.equal(mod.textDocumentKind('application/octet-stream'), null);
		assert.equal(mod.DOWNLOADED_TEXT.has('text/csv'), true);

		const encoder = new TextEncoder();
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode('<tag>&\0'));
				controller.close();
			},
		});
		const html = await new Response(
			mod.textDocumentBody(body, 'text/plain; charset=invalid-label', 'text'),
		).text();
		assert.ok(html.includes('&lt;tag&gt;&amp;\uFFFD'));
		assert.ok(html.endsWith('</pre></body></html>'));

		const emptyJson = await new Response(
			mod.textDocumentBody(null, 'application/json', 'json'),
		).text();
		assert.ok(emptyJson.includes('json-formatter-container'));
	} finally {
		cleanup();
	}
});

test('server extensions storeProof: verifyStorePackage rejects malformed CRX3 headers and ZIP markers', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/storeProof.ts',
		'storeProof',
	);
	try {
		const id = 'a'.repeat(32);
		await assert.rejects(
			() => mod.verifyStorePackage(new Uint8Array(8), id),
			/Invalid Chrome Web Store package signature/,
		);

		// bad magic
		const badMagic = new Uint8Array(24);
		await assert.rejects(
			() => mod.verifyStorePackage(badMagic, id),
			/Invalid Chrome Web Store package signature/,
		);

		// valid magic/version but header length overflows file
		const header = new Uint8Array(24);
		const view = new DataView(header.buffer);
		view.setUint32(0, 0x34327243, true); // Cr24
		view.setUint32(4, 3, true);
		view.setUint32(8, 100, true);
		await assert.rejects(
			() => mod.verifyStorePackage(header, id),
			/Invalid Chrome Web Store package signature/,
		);

		// embedded PK\x05\x06 EOCD inside signed header rejected
		view.setUint32(8, 8, true);
		header.set([0x50, 0x4b, 0x05, 0x06], 12);
		await assert.rejects(
			() => mod.verifyStorePackage(header, id),
			/Invalid Chrome Web Store package signature/,
		);

		// valid header envelope with empty protobuf (missing signedData tag 10000)
		header.set([0, 0, 0, 0], 12);
		await assert.rejects(
			() => mod.verifyStorePackage(header, id),
			/Invalid Chrome Web Store package signature/,
		);
	} finally {
		cleanup();
	}
});
