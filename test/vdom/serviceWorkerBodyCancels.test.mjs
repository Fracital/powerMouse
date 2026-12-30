import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('webStore.fetch catches redirect response body cancel rejections', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/server/serviceWorker.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'if (!REDIRECTS.includes(response.status) || !location) return response; await response.body?.cancel().catch(() => {}); try { url = new URL(location, url).href; } catch (error) { break; }',
		),
		'webStore.fetch must catch rejections when cancelling redirect response bodies',
	);
});

test('keepBundle cancels non-ok or non-basic fetched response bodies', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/server/serviceWorker.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			"const response = prefetched ?? (await fetch(url)); if (!response.ok || response.type !== 'basic') { response.body?.cancel().catch(() => {}); return; }",
		),
		'keepBundle must cancel response.body (not only prefetched?.body) when response is not ok or not basic',
	);
});
