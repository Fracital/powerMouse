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

const { normalizeWsHandoffUrl } = await loadModule('src/edgeBundleWire.ts');

function refNormalizeWsHandoffUrl(raw) {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return null;
		parsed.hash = '';
		return parsed.href;
	} catch {
		return null;
	}
}

describe('src/edgeBundleWire normalizeWsHandoffUrl', () => {
	test('matches new URL normalization across canonical, guarded, and invalid inputs', () => {
		const cases = [
			'wss://chat.example.com/socket',
			'wss://chat.example.com/socket?room=1&mode=fast#frag',
			'ws://local.example.test/live#',
			'wss://example.com',
			'WSS://EXAMPLE.COM/path#x',
			'wss://example.com:8443/ws',
			'ws://127.0.0.1:9000/ws',
			'wss://[::1]:8443/ws',
			'wss://user:pass@example.com/ws#h',
			'wss://xn--bcher-kva.example/ws',
			'wss://xn--99999999.example/ws',
			'wss://-bad.example/ws',
			'wss://bad-.example/ws',
			'wss://a..b.example/ws',
			'wss://example.com/a/./b',
			'wss://example.com/a/../b',
			'wss://example.com/a/%2e%2e/b',
			'wss://example.com/a/.?x=1',
			'wss://example.com/a/..?x=1',
			"wss://example.com/a'b",
			'wss://example.com/a{b}c',
			'wss://example.com/a?q=1&b=2/..',
			'wss://example.com/a\\b',
			'https://example.com/ws',
			'http://example.com/ws',
			'not a url',
			'',
		];
		for (const input of cases) {
			assert.equal(
				normalizeWsHandoffUrl(input),
				refNormalizeWsHandoffUrl(input),
				input,
			);
		}
	});
});
