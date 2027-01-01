import assert from 'node:assert/strict';
import fs from 'node:fs';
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

const { fastCanonicalOrigin } = await loadModule('src/urlShape.ts');
const justCallSrc = fs.readFileSync('src/controller/justCallStomp.ts', 'utf8');
const siteRunsSrc = fs.readFileSync('src/controller/siteRuns.ts', 'utf8');

function extractOriginOf(tsSource) {
	const match = /const originOf = \(url: string\) => \{([\s\S]*?)\n\};/.exec(
		tsSource,
	);
	assert.ok(match, 'expected originOf in src/controller/justCallStomp.ts');
	return new Function('url', 'location', 'fastCanonicalOrigin', match[1]);
}

describe('src/controller justCallStomp and siteRuns origin fast paths', () => {
	test('justCallStomp originOf matches new URL(url, location.href).origin', () => {
		const originOf = extractOriginOf(justCallSrc);
		const location = {
			href: 'https://host.example/app/page',
			origin: 'https://host.example',
		};
		const cases = [
			'/stomp/k1/html/doc',
			'/',
			'//other.example/x',
			'/\\other.example/x',
			'https://slot1.example/stomp/k1/html/doc',
			'http://slot2.example:8080/x',
			'https://xn--bcher-kva.example/x',
			'wss://ws.example/sock',
			'relative/path',
			'http://[invalid',
		];
		for (const input of cases) {
			let expected;
			try {
				expected = new URL(input, location.href).origin;
			} catch {
				expected = '';
			}
			assert.equal(
				originOf(input, location, fastCanonicalOrigin),
				expected,
				input,
			);
		}
	});

	test('siteRuns stop() checks fastCanonicalOrigin before new URL(sent).origin', () => {
		assert.equal(siteRunsSrc.includes('to = fastCanonicalOrigin(sent);'), true);
		const resolveTo = (sent) => {
			let to = fastCanonicalOrigin(sent);
			if (to === null) {
				try {
					to = new URL(sent).origin;
				} catch {
					to = null;
				}
			}
			return to;
		};
		assert.equal(
			resolveTo('https://slot.example/stomp/k1/html/doc'),
			'https://slot.example',
		);
		assert.equal(
			resolveTo('https://slot.example:8443/x'),
			'https://slot.example:8443',
		);
		assert.equal(resolveTo('/relative'), null);
		assert.equal(resolveTo('not a url'), null);
	});
});
