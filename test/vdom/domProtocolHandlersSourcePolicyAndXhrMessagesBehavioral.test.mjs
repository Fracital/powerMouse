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

const { protocolHandler } = await loadModule(
	'src/inject/dom/protocolHandlers.ts',
);
const { sourcePolicy } = await loadModule('src/inject/dom/sourcePolicy.ts');
const { xhrMessage } = await loadModule('src/inject/dom/xhrMessages.ts');

describe('src/inject/dom/protocolHandlers, sourcePolicy, and xhrMessages behavioral', () => {
	test('protocolHandler accepts allowlisted and web+ schemes with %s and rejects invalid inputs', () => {
		assert.equal(
			protocolHandler(globalThis, 'registerProtocolHandler', [
				'mailto',
				'https://example.com/?u=%s',
			]),
			undefined,
		);
		assert.equal(
			protocolHandler(globalThis, 'registerProtocolHandler', [
				'WEB+CUSTOM',
				'https://example.com/?u=%s',
			]),
			undefined,
		);
		assert.throws(
			() =>
				protocolHandler(globalThis, 'registerProtocolHandler', [
					'http',
					'https://example.com/?u=%s',
				]),
			(err) => err.name === 'SecurityError' && err.message.includes("'http'"),
		);
		assert.throws(
			() =>
				protocolHandler(globalThis, 'registerProtocolHandler', [
					'constructor',
					'https://example.com/?u=%s',
				]),
			(err) => err.name === 'SecurityError',
		);
		assert.throws(
			() =>
				protocolHandler(globalThis, 'registerProtocolHandler', [
					'web+1bad',
					'https://example.com/?u=%s',
				]),
			(err) => err.name === 'SecurityError',
		);
		assert.throws(
			() =>
				protocolHandler(globalThis, 'unregisterProtocolHandler', [
					'mailto',
					'https://example.com/',
				]),
			(err) =>
				err.name === 'SyntaxError' &&
				err.message.includes('unregisterProtocolHandler') &&
				err.message.includes('%s'),
		);
	});

	test('sourcePolicy resolves rel=noreferrer, referrerpolicy, form submitter, and null-prototype guards', () => {
		const el = (nodeName, attrs = {}, form = undefined) => ({
			nodeName,
			form,
			getAttribute: (name) => (name in attrs ? attrs[name] : null),
		});

		assert.equal(sourcePolicy(null), '');
		assert.equal(
			sourcePolicy(
				el('A', { rel: 'noopener NoReferrer', referrerpolicy: 'origin' }),
			),
			'no-referrer',
		);
		assert.equal(
			sourcePolicy(
				el('A', { rel: 'xnoreferrer', referrerpolicy: 'STRICT-ORIGIN' }),
			),
			'strict-origin',
		);
		assert.equal(
			sourcePolicy(el('AREA', { referrerpolicy: 'constructor' })),
			'',
		);
		assert.equal(
			sourcePolicy(el('AREA', { referrerpolicy: 'same-origin' })),
			'same-origin',
		);

		const form = el('FORM', { rel: 'external\tnoreferrer' });
		assert.equal(sourcePolicy(el('BUTTON', {}, form)), 'no-referrer');
		assert.equal(
			sourcePolicy(el('FORM', { rel: 'nofollow', referrerpolicy: 'origin' })),
			'',
		);
		assert.equal(
			sourcePolicy({
				nodeName: 'A',
				getAttribute() {
					throw new Error('boom');
				},
			}),
			'',
		);
	});

	test('xhrMessage formats all 10 Chrome XMLHttpRequest error messages', () => {
		assert.match(xhrMessage('timeout'), /Timeouts cannot be set/);
		assert.match(xhrMessage('withCredentials'), /UNSENT or OPENED/);
		assert.match(
			xhrMessage('responseText', 'json'),
			/'responseText'.*'text'.*'json'/,
		);
		assert.match(
			xhrMessage('responseXML', 'blob'),
			/'responseXML'.*'document'.*'blob'/,
		);
		assert.match(xhrMessage('responseTypeLate'), /LOADING or DONE/);
		assert.match(xhrMessage('responseTypeSync'), /synchronous requests/);
		assert.match(xhrMessage('responseTypeValue', 'xml'), /'xml'/);
		assert.match(
			xhrMessage('overrideMimeType'),
			/MimeType cannot be overridden/,
		);
		assert.match(xhrMessage('url'), /Invalid URL/);
		assert.match(xhrMessage('open'), /response type or timeout/);
	});
});
