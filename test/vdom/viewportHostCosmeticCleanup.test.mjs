import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('ViewportHost resetForNavigation and dispose clear cosmetic timers and sets', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/vdom/ViewportHost.ts'), 'utf8'),
	);
	const matches =
		src.match(
			/this\.clearImageRetryTimers\(\); this\.disconnectLazyImgObserver\(\); this\.resetCosmeticClassIdState\(\); if \(this\.cosmeticProceduralTimer !== null\) \{ clearTimeout\(this\.cosmeticProceduralTimer\); this\.cosmeticProceduralTimer = null; \}/g,
		)?.length ?? 0;
	assert.equal(
		matches,
		2,
		`expected cosmetic timer/set cleanup in both resetForNavigation and dispose, found ${matches}`,
	);
});
