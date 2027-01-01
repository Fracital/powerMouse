import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadProtocolHandlers() {
	const outDir = join(
		tmpdir(),
		`stomp-protocol-handlers-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'protocolHandlers.mjs');
	await esbuild.build({
		entryPoints: ['src/inject/dom/protocolHandlers.ts'],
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

test('protocolHandler accepts safelisted and web+ schemes with %s and throws DOMException errors otherwise (E1101)', async () => {
	const { mod, cleanup } = await loadProtocolHandlers();
	try {
		const { protocolHandler } = mod;

		assert.equal(
			protocolHandler(globalThis, 'registerProtocolHandler', [
				'mailto',
				'https://example.com/?to=%s',
			]),
			undefined,
		);
		assert.equal(
			protocolHandler(globalThis, 'registerProtocolHandler', [
				'web+BAD',
				'https://example.com/?q=%s',
			]),
			undefined,
		);
		assert.equal(
			protocolHandler(globalThis, 'registerProtocolHandler', [
				'MAILTO',
				'https://example.com/?to=%s',
			]),
			undefined,
		);

		assert.throws(
			() =>
				protocolHandler(globalThis, 'registerProtocolHandler', [
					'javascript',
					'https://example.com/?x=%s',
				]),
			(err) => err?.name === 'SecurityError',
		);
		assert.throws(
			() =>
				protocolHandler(globalThis, 'registerProtocolHandler', [
					'web+123',
					'https://example.com/?x=%s',
				]),
			(err) => err?.name === 'SecurityError',
		);
		assert.throws(
			() =>
				protocolHandler(globalThis, 'registerProtocolHandler', [
					'mailto',
					'https://example.com/no-placeholder',
				]),
			(err) => err?.name === 'SyntaxError',
		);
	} finally {
		cleanup();
	}
});
