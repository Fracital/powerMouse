import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('ImportScripts coerces each argument once before failsToParse and URL parsing', () => {
	const src = readFileSync(
		new URL(
			'../../src/inject/worker/modules/ImportScripts.ts',
			import.meta.url,
		),
		'utf8',
	);
	assert.match(
		src,
		/const rawArgs = args\.map\(\(arg\) => `\$\{arg\}`\);\s*if \(rawArgs\.some\(\(raw\) => failsToParse\(client, raw\)\)\)\s*return Reflect\.apply\(target, that, rawArgs\);/,
	);
	assert.match(src, /new URL\(rawArgs\[i\], client\.url\.toString\(\)\)/);
});

test('ServiceWorkerGlobal WindowClient.navigate guards invalid URL with global.TypeError', () => {
	const src = readFileSync(
		new URL(
			'../../src/inject/worker/modules/ServiceWorkerGlobal.ts',
			import.meta.url,
		),
		'utf8',
	);
	assert.match(
		src,
		/let targetUrl: string;\s*try \{\s*targetUrl = new URL\(raw, moduleClient\.url\.toString\(\)\)\.href;\s*\} catch \{\s*throw new global\.TypeError\(/,
	);
});
