import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('worker FetchEvent reads init.request once and worker Permissions guards prototype keys', () => {
	const swSrc = readFileSync(
		'src/inject/worker/modules/ServiceWorkerGlobal.ts',
		'utf8',
	);
	assert.match(swSrc, /const request = init\.request;/);
	assert.match(swSrc, /if \(!\(request instanceof global\.Request\)\)/);
	assert.match(swSrc, /request: request as Request,/);

	const permSrc = readFileSync(
		'src/inject/worker/modules/Permissions.ts',
		'utf8',
	);
	assert.match(
		permSrc,
		/const siteState = \(name: string\): PermissionState =>\s*Object\.prototype\.hasOwnProperty\.call\(states, name\)/,
	);
});
