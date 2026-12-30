import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

describe('scripts/dev.mjs PORT parsing bounds', () => {
	it('uses radix 10 and bounds PORT to 1..65535 with 8080 fallback', () => {
		const src = fs.readFileSync('scripts/dev.mjs', 'utf8');
		assert.match(src, /parseInt\(process\.env\.PORT \|\| '', 10\)/);
		assert.match(src, /rawPort > 0 && rawPort < 65536 \? rawPort : 8080/);
	});
});
