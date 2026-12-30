import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('rtc records decoders validate buffer bounds before DataView reads', () => {
	const src = fs.readFileSync('src/rtc/records.ts', 'utf8');
	assert.match(
		src,
		/if \(bytes\.length < 5\)\s*throw new RangeError\('Truncated OUT_TRANSMIT record header'\);/,
	);
	assert.match(
		src,
		/if \(5 \+ srcLen > bytes\.length\)\s*throw new RangeError\('Truncated OUT_TRANSMIT source address'\);/,
	);
	assert.match(
		src,
		/if \(at \+ dstLen > bytes\.length\)\s*throw new RangeError\('Truncated OUT_TRANSMIT destination address'\);/,
	);
	assert.match(
		src,
		/if \(bytes\.length < 3\)\s*throw new RangeError\('Truncated ChannelData record header'\);/,
	);
	assert.match(
		src,
		/if \(bytes\.length < 25\)\s*throw new RangeError\('Truncated OUT_MEDIA_DATA record header'\);/,
	);
	assert.match(
		src,
		/if \(at \+ 7 \+ 4 \* depCount > bytes\.length\)\s*throw new RangeError\('Truncated OUT_MEDIA_DATA svc dependencies'\);/,
	);
});
