import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { xhrMessage } = await loadModule('src/inject/dom/xhrMessages.ts');
const { parseMime, overrideMime, finalMime, isXMLType, decodeText } =
	await loadModule('src/inject/xhrText.ts');

describe('src/inject/dom/xhrMessages', () => {
	test('formats timeout, responseText, responseXML, and responseTypeValue messages', () => {
		assert.match(
			xhrMessage('timeout'),
			/^Failed to set the 'timeout' property on 'XMLHttpRequest': /,
		);
		assert.equal(
			xhrMessage('responseText', 'blob'),
			"Failed to read the 'responseText' property from 'XMLHttpRequest': The value is only accessible if the object's 'responseType' is '' or 'text' (was 'blob').",
		);
		assert.equal(
			xhrMessage('responseXML', 'json'),
			"Failed to read the 'responseXML' property from 'XMLHttpRequest': The value is only accessible if the object's 'responseType' is '' or 'document' (was 'json').",
		);
		assert.equal(
			xhrMessage('responseTypeValue', 'bogus'),
			"The provided value 'bogus' is not a valid enum value of type XMLHttpRequestResponseType.",
		);
		assert.match(xhrMessage('url'), /Invalid URL$/);
	});
});

describe('src/inject/xhrText', () => {
	test('parseMime, overrideMime, finalMime, and isXMLType follow XHR rules', () => {
		assert.deepEqual(parseMime('Text/HTML; charset="UTF-8"'), {
			essence: 'text/html',
			charset: 'UTF-8',
		});
		assert.equal(parseMime('invalid'), null);
		assert.deepEqual(overrideMime('not-a-mime'), {
			essence: 'application/octet-stream',
			charset: null,
		});
		assert.deepEqual(
			finalMime(
				{ essence: 'text/plain', charset: null },
				'application/xml; charset=iso-8859-1',
			),
			{ essence: 'text/plain', charset: 'iso-8859-1' },
		);
		assert.equal(isXMLType('text/xml'), true);
		assert.equal(isXMLType('application/xml'), true);
		assert.equal(isXMLType('application/svg+xml'), true);
		assert.equal(isXMLType('text/html'), false);
	});

	test('decodeText handles empty input, UTF-8, BOM, and XML declaration', () => {
		assert.equal(decodeText(new ArrayBuffer(0), 'utf-8'), '');
		const utf8 = new TextEncoder().encode('hello');
		assert.equal(decodeText(utf8.buffer, 'utf-8'), 'hello');

		// UTF-8 BOM overrides unknown charset.
		const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x6f, 0x6b]);
		assert.equal(decodeText(bom.buffer, 'no-such-charset'), 'ok');

		// XML declaration selects charset when xml=true and no explicit charset.
		const xml = new TextEncoder().encode(
			'<?xml version="1.0" encoding="utf-8"?><r/>',
		);
		assert.equal(
			decodeText(xml.buffer, null, true),
			'<?xml version="1.0" encoding="utf-8"?><r/>',
		);
	});
});
