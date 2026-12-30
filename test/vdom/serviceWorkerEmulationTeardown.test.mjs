import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '..', '..');

function sliceAfter(source, needle, length) {
	const index = source.indexOf(needle);
	assert.notEqual(index, -1, `Expected to find ${needle}`);
	return source.slice(index, index + length);
}

test('serviceWorkerEmulation call closes privateChannel ports on throw or falsy postToWorker', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/modules/serviceWorkerEmulation.ts'),
		'utf8',
	);
	const body = sliceAfter(src, 'if (!routed) {', 1100);
	assert.match(body, /const \[port, theirs\] = privateChannel\(\);/);
	assert.match(
		body,
		/try\s*\{[\s\S]*posted = routed\.postToWorker\([\s\S]*\}\s*catch\s*\(error\)\s*\{[\s\S]*closePort\(port\);[\s\S]*closePort\(theirs\);[\s\S]*throw error;[\s\S]*\}/,
	);
	assert.match(
		body,
		/if\s*\(!posted\)\s*\{[\s\S]*closePort\(port\);[\s\S]*closePort\(theirs\);[\s\S]*reject\(/,
	);
});

test('serviceWorkerEmulation postMessage skips channel when unrouted and closes ports on failure', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/modules/serviceWorkerEmulation.ts'),
		'utf8',
	);
	const body = sliceAfter(
		src,
		'postMessage: (worker, registration, message, transfer) => {',
		950,
	);
	assert.match(body, /if\s*\(!routed\)\s*return;/);
	assert.match(
		body,
		/try\s*\{[\s\S]*posted = routed\.postToWorker\([\s\S]*\}\s*catch\s*\(error\)\s*\{[\s\S]*closePort\(port\);[\s\S]*closePort\(theirs\);[\s\S]*throw error;[\s\S]*\}/,
	);
	assert.match(
		body,
		/if\s*\(!posted\)\s*\{[\s\S]*closePort\(port\);[\s\S]*closePort\(theirs\);[\s\S]*return;[\s\S]*\}/,
	);
});

test('serviceWorkerEmulation removes readystatechange listener after startMessages', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/modules/serviceWorkerEmulation.ts'),
		'utf8',
	);
	const body = sliceAfter(src, 'const onReadyState = () => {', 300);
	assert.match(
		body,
		/global\.document\.removeEventListener\('readystatechange',\s*onReadyState\);/,
	);
	assert.match(body, /startMessages\(\);/);
});

test('ServiceWorkerGlobal guards outbox postToPort and portOf rejection', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/worker/modules/ServiceWorkerGlobal.ts'),
		'utf8',
	);
	const body = sliceAfter(src, 'const portOf = getServiceWorkerPort();', 650);
	assert.match(
		body,
		/try\s*\{[\s\S]*postToPort\(arrived, data, transfer\);[\s\S]*\}\s*catch\s*\(error\)\s*\{/,
	);
	assert.match(body, /\(\)\s*=>\s*\{\s*outbox\.length = 0;\s*\}/);
});
