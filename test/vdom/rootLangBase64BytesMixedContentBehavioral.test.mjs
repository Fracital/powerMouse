import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-root-lbbm-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outLang = join(outDir, 'acceptLanguage.mjs');
	const outB64 = join(outDir, 'base64.mjs');
	const outBytes = join(outDir, 'byteString.mjs');
	const outMc = join(outDir, 'mixedContentNotices.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/acceptLanguage.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outLang,
		}),
		esbuild.build({
			entryPoints: ['src/base64.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outB64,
		}),
		esbuild.build({
			entryPoints: ['src/byteString.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outBytes,
		}),
		esbuild.build({
			entryPoints: ['src/mixedContentNotices.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outMc,
		}),
	]);
	const [lang, b64, bytes, mc] = await Promise.all([
		import(pathToFileURL(outLang).href),
		import(pathToFileURL(outB64).href),
		import(pathToFileURL(outBytes).href),
		import(pathToFileURL(outMc).href),
	]);
	return {
		lang,
		b64,
		bytes,
		mc,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('root acceptLanguage, base64, byteString, and mixedContentNotices behavioral', async () => {
	const { lang, b64, bytes, mc, cleanup } = await loadModules();
	try {
		// acceptLanguage
		assert.equal(lang.acceptLanguage(undefined), null);
		assert.equal(lang.acceptLanguage([]), null);
		const frozen = Object.freeze(['en-US', 'fr-FR', 'de']);
		assert.equal(
			lang.acceptLanguage(frozen),
			'en-US,en;q=0.9,fr-FR;q=0.8,fr;q=0.7,de;q=0.6',
		);
		assert.equal(
			lang.acceptLanguage(frozen),
			'en-US,en;q=0.9,fr-FR;q=0.8,fr;q=0.7,de;q=0.6',
		);
		assert.equal(lang.acceptLanguage(['en-US', 'en']), 'en-US,en;q=0.9');
		// Quality floor at 0.1
		const many = Array.from({ length: 12 }, (_, i) => `l${i}`);
		assert.ok(lang.acceptLanguage(many)?.endsWith(',l11;q=0.1'));

		// base64: short path (<= 48 bytes) and pair-table path (> 48 bytes) with rem 0/1/2
		assert.equal(b64.encodeBase64(new Uint8Array(0)), '');
		assert.deepEqual(Array.from(b64.decodeBase64('')), []);
		for (const len of [1, 2, 3, 47, 48, 49, 50, 51, 64]) {
			const data = new Uint8Array(len);
			for (let i = 0; i < len; i++) data[i] = (i * 37 + 13) & 0xff;
			const encoded = b64.encodeBase64(data);
			assert.equal(encoded, Buffer.from(data).toString('base64'));
			assert.deepEqual(Array.from(b64.decodeBase64(encoded)), Array.from(data));
		}

		// byteString
		assert.equal(bytes.pastASCII('ascii'), false);
		assert.equal(bytes.pastASCII('caf\u00e9'), true);
		assert.equal(bytes.utf8Text('plain'), 'plain');
		const utf8Raw = bytes.utf8Bytes('caf\u00e9');
		assert.equal(utf8Raw, 'caf\xc3\xa9');
		assert.equal(bytes.utf8Text(utf8Raw), 'caf\u00e9');
		assert.equal(bytes.utf8Text('\xff'), null);

		// mixedContentNotices
		assert.equal(mc.typeName('script'), 'script');
		assert.equal(mc.typeName('style'), 'stylesheet');
		assert.equal(mc.typeName('worker'), 'Worker');
		assert.equal(mc.typeName('unknown'), 'resource');
		const blocked = mc.noticeText(
			{
				kind: 'blocked',
				destination: 'script',
				url: 'http://insecure.test/a.js',
			},
			'https://secure.test/',
		);
		assert.equal(blocked.level, 'error');
		assert.match(
			blocked.text,
			/insecure script 'http:\/\/insecure\.test\/a\.js'/,
		);
		assert.equal(
			mc.noticeText(
				{ kind: 'upgraded', url: 'http://insecure.test/i.png' },
				'https://secure.test/',
			).level,
			'warn',
		);
		assert.match(
			mc.noticeText(
				{ kind: 'not-upgraded-ip', url: 'http://1.2.3.4/i.png' },
				'https://secure.test/',
			).text,
			/IP address/,
		);
		assert.match(
			mc.noticeText(
				{ kind: 'not-upgraded-local', url: 'http://localhost/i.png' },
				'https://secure.test/',
			).text,
			/local network/,
		);
		assert.match(
			mc.noticeText(
				{
					kind: 'should-also',
					destination: 'image',
					url: 'http://insecure.test/i.png',
				},
				'https://secure.test/',
			).text,
			/should also be served over HTTPS/,
		);
		assert.match(
			mc.noticeText(
				{ kind: 'form', url: 'http://insecure.test/submit' },
				'https://secure.test/',
			).text,
			/contains a form/,
		);
		const ws = mc.noticeText(
			{ kind: 'websocket', url: 'ws://insecure.test/sock' },
			'https://secure.test/',
		);
		assert.equal(ws.level, 'error');
		assert.match(ws.text, /insecure WebSocket/);
	} finally {
		cleanup();
	}
});
