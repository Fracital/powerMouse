import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-cs-csp-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						decodeText,
						documentEncoding,
						sniffCharset,
					} from './src/server/charset.ts';
					export {
						ancestorAllowed,
						hopRefusals,
						sourcesMatch,
					} from './src/cspSources.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

const enc = new TextEncoder();

test('charset sniffCharset, documentEncoding, and decodeText follow HTML Encoding rules', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.sniffCharset(new Uint8Array(0), null), null);
		assert.equal(
			mod.sniffCharset(
				new Uint8Array([0xef, 0xbb, 0xbf, 0x61]),
				'text/html; charset=windows-1252',
			),
			'utf-8',
		);
		assert.equal(
			mod.sniffCharset(
				enc.encode('<meta charset="iso-8859-1">'),
				'text/html; charset=utf-8',
			),
			'utf-8',
		);
		assert.equal(
			mod.sniffCharset(
				enc.encode('<!-- <meta charset="latin1"> --><meta charset="utf-8">'),
				null,
			),
			'utf-8',
		);
		assert.equal(
			mod.sniffCharset(
				enc.encode(
					'<meta http-equiv="content-type" content="text/html; charset=iso-8859-1">',
				),
				null,
			),
			'iso-8859-1',
		);
		assert.equal(
			mod.sniffCharset(
				enc.encode(
					'<meta content="text/html; charset=windows-1252" http-equiv="content-type">',
				),
				null,
			),
			'windows-1252',
		);
		assert.equal(
			mod.sniffCharset(
				enc.encode('<?xml version="1.0" encoding="iso-8859-1"?>'),
				null,
			),
			'iso-8859-1',
		);

		assert.equal(
			mod.documentEncoding(
				enc.encode('hi'),
				'text/html; charset=x-user-defined',
			),
			'windows-1252',
		);
		assert.equal(
			mod.documentEncoding(enc.encode('hi'), 'text/html; charset=iso-8859-1'),
			'windows-1252',
		);
		assert.equal(
			mod.documentEncoding(enc.encode('hi'), 'text/html; charset=utf-16le'),
			'utf-8',
		);
		assert.equal(
			mod.documentEncoding(new Uint8Array([0xff, 0xfe, 0x61, 0x00]), null),
			'utf-16le',
		);
		assert.equal(
			mod.documentEncoding(new Uint8Array([0xfe, 0xff, 0x00, 0x61]), null),
			'utf-16be',
		);

		assert.equal(mod.decodeText(enc.encode('ok'), 'no-such-charset'), 'ok');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('cspSources sourcesMatch, ancestorAllowed, and hopRefusals enforce source expressions', async () => {
	const { mod, dir } = await loadModules();
	try {
		const self = new URL('https://app.example/dir/page.html');
		assert.equal(
			mod.sourcesMatch(["'self'"], new URL('https://app.example/other'), self),
			true,
		);
		assert.equal(
			mod.sourcesMatch(["'self'"], new URL('http://app.example/other'), self),
			false,
		);
		assert.equal(
			mod.sourcesMatch(
				['https://*.example'],
				new URL('https://sub.app.example/x'),
				self,
			),
			true,
		);
		assert.equal(
			mod.sourcesMatch(
				['https://*.example'],
				new URL('https://example/x'),
				self,
			),
			false,
		);
		assert.equal(
			mod.sourcesMatch(
				['https://cdn.example/js/'],
				new URL('https://cdn.example/js/app.js'),
				self,
			),
			true,
		);
		assert.equal(
			mod.sourcesMatch(
				['https://cdn.example/js/'],
				new URL('https://cdn.example/css/app.css'),
				self,
			),
			false,
		);

		assert.equal(
			mod.ancestorAllowed(["'self'", 'https://parent.example'], 'null', self),
			false,
		);
		assert.equal(
			mod.ancestorAllowed(
				["'self'", 'https://parent.example'],
				'https://parent.example',
				self,
			),
			true,
		);
		assert.equal(
			mod.ancestorAllowed(["'self'"], 'https://evil.example', self),
			false,
		);

		const policies = [
			['script-src', ["'self'"], true, self.href],
			['img-src', ['https:'], true, self.href],
		];
		assert.equal(
			mod.hopRefusals(
				policies,
				'script-src',
				new URL('https://evil.example/a.js'),
			).length,
			1,
		);
		assert.equal(
			mod.hopRefusals(
				policies,
				'script-src',
				new URL('https://app.example/a.js'),
			).length,
			0,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
