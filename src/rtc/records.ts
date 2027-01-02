// The stack's boundary (rust/rtc/src/lib.rs): records in and out of the
// wasm instance, and the few exports it has. Text records are `key=value`
// fields separated by 0x1f; datagrams, channel data and media frames are
// binary.

export const SEP = '\x1f';

export const OUT_TRANSMIT = 1;
export const OUT_EVENT = 2;
export const OUT_CHANNEL_DATA = 3;
export const OUT_TIMEOUT = 4;
export const OUT_RESULT = 5;
export const OUT_MEDIA_DATA = 6;

export const IN_DATAGRAM = 1;
export const IN_CONTROL = 2;
export const IN_CHANNEL_SEND = 3;
export const IN_MEDIA_WRITE = 4;

// frame flags (rust/rtc/src/media.rs)
/** a keyframe (received frames: the stack reads it off the payload) */
export const FLAG_KEYFRAME = 1;
/** nothing was lost between this frame and the one before it (received frames) */
export const FLAG_CONTIGUOUS = 2;
/** the first frame after a silence */
export const FLAG_TALKSPURT = 4;
/** the audio level says a voice is speaking */
export const FLAG_VOICE = 8;
/** a picture's dependency descriptor goes with it (`Frame.svc`) */
export const FLAG_DESCRIBED = 16;
/** a received picture's next layer follows in another frame */
export const FLAG_PART = 32;
/** "none" for a frame's level and orientation */
export const ABSENT = 255;

/** what a received frame's payload type carries (`codec_id` in the crate) */
export const CODECS: Record<number, string> = {
	1: 'opus',
	2: 'PCMU',
	3: 'PCMA',
	4: 'G722',
	5: 'CN',
	6: 'telephone-event',
	10: 'VP8',
	11: 'VP9',
	12: 'H264',
	13: 'AV1',
	14: 'H265',
};

export interface StackExports {
	memory: WebAssembly.Memory;
	_initialize?: () => void;
	a(len: number): number;
	f(ptr: number, len: number): void;
	c(ptr: number, len: number): number;
	i(id: number, kind: number, ptr: number, len: number): number;
	t(id: number): number;
	o(id: number): number;
	p(): number;
	d(id: number): void;
	l(ptr: number, len: number): number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** a text record from fields; a value may hold anything but the separator */
export function encodeAsciiOrUtf8(value: string): Uint8Array {
	const len = value.length;
	if (len > 128) return encoder.encode(value);
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c > 127) return encoder.encode(value);
		out[i] = c;
	}
	return out;
}

export function encodeText(
	fields: Record<string, string | number>,
): Uint8Array {
	let text = '';
	for (const key in fields) {
		if (Object.prototype.hasOwnProperty.call(fields, key)) {
			text =
				text === ''
					? `${key}=${fields[key]}`
					: `${text}${SEP}${key}=${fields[key]}`;
		}
	}
	return encodeAsciiOrUtf8(text);
}

export function decodeText(bytes: Uint8Array): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	const text = decoder.decode(bytes);
	const len = text.length;
	let pos = 0;
	while (pos < len) {
		let end = text.indexOf(SEP, pos);
		if (end === -1) end = len;
		const eq = text.indexOf('=', pos);
		if (eq !== -1 && eq < end) {
			out[text.slice(pos, eq)] = text.slice(eq + 1, end);
		}
		pos = end + 1;
	}
	return out;
}

const NON_ASCII_RE = /[\u0080-\uffff]/;

function isAscii(text: string): boolean {
	if (text.length >= 128) return !NON_ASCII_RE.test(text);
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) > 0x7f) return false;
	}
	return true;
}

/** `[proto u8][src len u16][src][dst len u16][dst][bytes]` */
export function encodeDatagram(
	proto: 'udp' | 'tcp',
	source: string,
	destination: string,
	payload: Uint8Array,
): Uint8Array {
	if (isAscii(source) && isAscii(destination)) {
		const srcLen = source.length;
		const dstLen = destination.length;
		const out = new Uint8Array(5 + srcLen + dstLen + payload.length);
		out[0] = proto === 'udp' ? 1 : 2;
		out[1] = (srcLen >> 8) & 0xff;
		out[2] = srcLen & 0xff;
		for (let i = 0; i < srcLen; i++) out[3 + i] = source.charCodeAt(i);
		const dstOff = 3 + srcLen;
		out[dstOff] = (dstLen >> 8) & 0xff;
		out[dstOff + 1] = dstLen & 0xff;
		const dstStart = dstOff + 2;
		for (let i = 0; i < dstLen; i++)
			out[dstStart + i] = destination.charCodeAt(i);
		out.set(payload, dstStart + dstLen);
		return out;
	}
	const src = encodeAsciiOrUtf8(source);
	const dst = encodeAsciiOrUtf8(destination);
	const out = new Uint8Array(5 + src.length + dst.length + payload.length);
	out[0] = proto === 'udp' ? 1 : 2;
	out[1] = (src.length >>> 8) & 0xff;
	out[2] = src.length & 0xff;
	out.set(src, 3);
	const dstOff = 3 + src.length;
	out[dstOff] = (dst.length >>> 8) & 0xff;
	out[dstOff + 1] = dst.length & 0xff;
	out.set(dst, dstOff + 2);
	out.set(payload, dstOff + 2 + dst.length);
	return out;
}

export interface Transmit {
	proto: 'udp' | 'tcp';
	source: string;
	destination: string;
	payload: Uint8Array;
}

/** the payload of an OUT_TRANSMIT record (after its tag) */
export function decodeTransmit(bytes: Uint8Array): Transmit {
	if (bytes.length < 5)
		throw new RangeError('Truncated OUT_TRANSMIT record header');
	const srcLen = (bytes[1] << 8) | bytes[2];
	if (5 + srcLen > bytes.length)
		throw new RangeError('Truncated OUT_TRANSMIT source address');
	const source = decoder.decode(bytes.subarray(3, 3 + srcLen));
	const dstOff = 3 + srcLen;
	const dstLen = (bytes[dstOff] << 8) | bytes[dstOff + 1];
	const at = dstOff + 2;
	if (at + dstLen > bytes.length)
		throw new RangeError('Truncated OUT_TRANSMIT destination address');
	const destination = decoder.decode(bytes.subarray(at, at + dstLen));
	return {
		proto: bytes[0] === 1 ? 'udp' : 'tcp',
		source,
		destination,
		payload: bytes.subarray(at + dstLen),
	};
}

/** `[channel u16][binary u8][bytes]` */
export function encodeChannelSend(
	channel: number,
	binary: boolean,
	payload: Uint8Array,
): Uint8Array {
	const out = new Uint8Array(3 + payload.length);
	out[0] = (channel >>> 8) & 0xff;
	out[1] = channel & 0xff;
	out[2] = binary ? 1 : 0;
	out.set(payload, 3);
	return out;
}

export function decodeChannelData(bytes: Uint8Array): {
	channel: number;
	binary: boolean;
	payload: Uint8Array;
} {
	if (bytes.length < 3)
		throw new RangeError('Truncated ChannelData record header');
	return {
		channel: (bytes[0] << 8) | bytes[1],
		binary: bytes[2] === 1,
		payload: bytes.subarray(3),
	};
}

/** an encoded frame, to send or as received */
export interface Frame {
	/** the media section, by the stack's index */
	media: number;
	pt: number;
	flags: number;
	/** the audio level in -dBov (0 loudest, 127 silence), or ABSENT */
	level: number;
	/** the rotation as `urn:3gpp:video-orientation` numbers it, or ABSENT */
	orientation: number;
	/**
	 * A picture's color space as the color-space extension states it, its
	 * four bytes as one number (primaries, transfer, matrix, range and
	 * chroma siting); 0 or none for none
	 */
	colour?: number;
	/** the frame's time in units of its payload's clock */
	time: bigint;
	/** the simulcast layer, '' for none */
	rid: string;
	payload: Uint8Array;
	/** a received frame's RTP sequence number (its first packet's) */
	seq?: number;
	/** a picture's size for the page's encoded transform: a sent one's as encoded, a received one's as the stack read it */
	width?: number;
	height?: number;
	/** what a picture's dependency descriptor says, with FLAG_DESCRIBED */
	svc?: Svc;
}

/**
 * A picture's place among the others (its dependency descriptor): its id
 * (a received one's counted on past the wire's 16 bits), the ids of the
 * pictures it depends on, its layers; a sent one's temporal layers and
 * how many pictures back the base layer's last one is (its chain)
 */
export interface Svc {
	id: number;
	deps: number[];
	spatial?: number;
	temporal: number;
	layers?: number;
	chain?: number;
}

/**
 * `[media u8][pt u8][flags u8][level u8][orientation u8][colour u32][age ms u16][time u64][rid len u8][rid][svc][bytes]`:
 * `age` is how long ago the frame was captured; `svc` (FLAG_DESCRIBED) is
 * `[temporal layers u8][temporal u8][id u16][chain u8][count u8][how far back each dependency is, u8...][width u16][height u16]`
 * (the size the structure states)
 */
const EMPTY_RID = new Uint8Array(0);
const writeU16 = (out: Uint8Array, at: number, value: number) => {
	out[at] = value >>> 8;
	out[at + 1] = value;
};
const writeU32 = (out: Uint8Array, at: number, value: number) => {
	out[at] = value >>> 24;
	out[at + 1] = value >>> 16;
	out[at + 2] = value >>> 8;
	out[at + 3] = value;
};
const writeU64 = (out: Uint8Array, at: number, value: bigint) => {
	const hi = Number((value >> 32n) & 0xffffffffn);
	const lo = Number(value & 0xffffffffn);
	writeU32(out, at, hi);
	writeU32(out, at + 4, lo);
};
const readU16 = (bytes: Uint8Array, at: number): number =>
	(bytes[at] << 8) | bytes[at + 1];
const readU32 = (bytes: Uint8Array, at: number): number =>
	((bytes[at] << 24) |
		(bytes[at + 1] << 16) |
		(bytes[at + 2] << 8) |
		bytes[at + 3]) >>>
	0;
const readU64 = (bytes: Uint8Array, at: number): bigint =>
	(BigInt(readU32(bytes, at)) << 32n) | BigInt(readU32(bytes, at + 4));

export function encodeFrame(frame: Frame, age: number): Uint8Array {
	const rid = frame.rid ? encodeAsciiOrUtf8(frame.rid) : EMPTY_RID;
	const svc = frame.flags & FLAG_DESCRIBED ? frame.svc : undefined;
	const deps = svc ? svc.deps : [];
	const head = 20 + rid.length + (svc ? 10 + deps.length : 0);
	const out = new Uint8Array(head + frame.payload.length);
	out[0] = frame.media;
	out[1] = frame.pt;
	out[2] = svc ? frame.flags : frame.flags & ~FLAG_DESCRIBED;
	out[3] = frame.level;
	out[4] = frame.orientation;
	writeU32(out, 5, frame.colour ?? 0);
	writeU16(out, 9, Math.max(0, Math.min(65535, Math.round(age))));
	writeU64(out, 11, frame.time);
	out[19] = rid.length;
	if (rid.length) out.set(rid, 20);
	if (svc) {
		let at = 20 + rid.length;
		out[at++] = svc.layers ?? 1;
		out[at++] = svc.temporal;
		writeU16(out, at, svc.id & 0xffff);
		out[at + 2] = Math.min(255, svc.chain ?? 0);
		out[at + 3] = deps.length;
		at += 4;
		for (const dep of deps)
			out[at++] = Math.max(1, Math.min(255, svc.id - dep));
		writeU16(out, at, frame.width ?? 0);
		writeU16(out, at + 2, frame.height ?? 0);
	}
	out.set(frame.payload, head);
	return out;
}

/**
 * the payload of an OUT_MEDIA_DATA record (after its tag):
 * `[media u8][pt u8][codec u8][flags u8][level u8][orientation u8][colour u32][time u64][seq u16][rid len u8][rid][width u16][height u16][svc][bytes]`,
 * the size the one Chrome reads (0 by 0 for none), `svc` (FLAG_DESCRIBED)
 * `[id u32][spatial u8][temporal u8][count u8][dependencies u32...]`
 */
export function decodeMediaData(bytes: Uint8Array): Frame & { codec: string } {
	if (bytes.length < 25)
		throw new RangeError('Truncated OUT_MEDIA_DATA record header');
	const ridLen = bytes[20];
	let at = 25 + ridLen;
	if (at > bytes.length)
		throw new RangeError('Truncated OUT_MEDIA_DATA rid field');
	let svc: Svc | undefined;
	if (bytes[3] & FLAG_DESCRIBED) {
		if (at + 7 > bytes.length)
			throw new RangeError('Truncated OUT_MEDIA_DATA svc header');
		const depCount = bytes[at + 6];
		if (at + 7 + 4 * depCount > bytes.length)
			throw new RangeError('Truncated OUT_MEDIA_DATA svc dependencies');
		const deps = [];
		for (let n = 0; n < depCount; n++)
			deps.push(readU32(bytes, at + 7 + 4 * n));
		svc = {
			id: readU32(bytes, at),
			deps,
			spatial: bytes[at + 4],
			temporal: bytes[at + 5],
		};
		at += 7 + 4 * deps.length;
	}
	const frame: Frame & { codec: string } = {
		media: bytes[0],
		pt: bytes[1],
		codec: CODECS[bytes[2]] ?? '',
		flags: bytes[3],
		level: bytes[4],
		orientation: bytes[5],
		colour: readU32(bytes, 6),
		time: readU64(bytes, 10),
		seq: readU16(bytes, 18),
		rid: ridLen ? decoder.decode(bytes.subarray(21, 21 + ridLen)) : '',
		width: readU16(bytes, 21 + ridLen),
		height: readU16(bytes, 23 + ridLen),
		payload: bytes.subarray(at),
	};
	if (svc) frame.svc = svc;
	return frame;
}

export const text = {
	encode: (value: string) => encodeAsciiOrUtf8(value),
	decode: (bytes: Uint8Array) => decoder.decode(bytes),
};
