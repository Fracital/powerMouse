import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

const source = fs.readFileSync('src/inject/dom/modules/DOMHooks.ts', 'utf8');

function extractReadbackURL(tsSource) {
	const match =
		/\treadbackURL\(value: string\): string \{([\s\S]*?)\n\t\}/.exec(tsSource);
	assert.ok(match, 'expected readbackURL in DOMHooks.ts');
	return new Function(
		'value',
		'scopePrefix',
		'routedPrefix',
		'openFragment',
		'unrouteURL',
		match[1],
	);
}

const readbackBody = extractReadbackURL(source);
const scopePrefix = () => 'https://proxy.example/stomp/';
const routedPrefix = () => 'https://proxy.example/stomp/k1/';
const openFragment = (_codec, frag) => frag;
const unrouteURL = (_client, value) =>
	value.endsWith('/ok') ? 'https://real.example/ok' : null;

function refReadbackURL(client, value) {
	if (!value.startsWith(scopePrefix(client))) return value;
	if (value.startsWith(`${routedPrefix(client)}inline:`)) {
		const hash = value.indexOf('#');
		const url = new URL(client.url.toString());
		url.hash =
			hash === -1
				? ''
				: `#${openFragment(client.codec, value.slice(hash + 1))}`;
		return url.href;
	}
	return unrouteURL(client, value) ?? value;
}

describe('src/inject/dom/modules/DOMHooks readbackURL fast path', () => {
	test('matches new URL behavior for inline URLs with and without fragments', () => {
		const baseUrls = [
			'https://real.example/page',
			'https://real.example/page?a=1',
			'https://real.example/page#old',
			'https://real.example/page#',
		];
		const values = [
			'https://other.example/x',
			'https://proxy.example/stomp/k1/inline:doc',
			'https://proxy.example/stomp/k1/inline:doc#',
			'https://proxy.example/stomp/k1/inline:doc#section',
			'https://proxy.example/stomp/k1/inline:doc#a b',
			'https://proxy.example/stomp/k1/ok',
			'https://proxy.example/stomp/k1/miss',
		];
		for (const base of baseUrls) {
			const client = { url: new URL(base), codec: {} };
			for (const value of values) {
				const got = readbackBody.call(
					{ client },
					value,
					scopePrefix,
					routedPrefix,
					openFragment,
					unrouteURL,
				);
				assert.equal(got, refReadbackURL(client, value), `${base} <- ${value}`);
			}
		}
	});
});
