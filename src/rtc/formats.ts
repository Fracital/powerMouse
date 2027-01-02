// What the stack may negotiate (docs/webrtc-over-wisp.md, section 16): the
// codecs and header extensions of this browser, read from an offer its own
// RTCPeerConnection wrote (the template: the page's stand-in asks a native
// connection for one once per document and never sets it anywhere). So the
// payload types, the format parameters and the extension ids a peer sees
// are this Chrome's, whichever version it is, and nothing here is a table
// of them.
import { all, parseSdp } from './sdp';

/**
 * Audio the worker can neither encode nor decode, which is therefore not
 * offered. None of this browser's: WebCodecs has Opus, and G.711 and G.722
 * are written by hand (g711.ts, g722.ts).
 */
const NOT_CARRIED = new Set<string>();

/** the stack's `codecs` and `exts` configuration fields */
export interface Formats {
	codecs: string;
	exts: string;
}

/**
 * A template offer as the stack's configuration: its `a=rtpmap` and
 * `a=fmtp` lines as `pt,name,clock,channels,fmtp` entries in the offer's
 * order, and its `a=extmap` lines as `id:uri` entries. null for an offer
 * without audio or video (a browser that would not make one).
 */
function isFormatsWs(c: number): boolean {
	return (
		c === 32 ||
		(c >= 9 && c <= 13) ||
		c === 160 ||
		c === 0xfeff ||
		(c >= 0x2000 && c <= 0x200a) ||
		c === 0x1680 ||
		c === 0x2028 ||
		c === 0x2029 ||
		c === 0x202f ||
		c === 0x205f ||
		c === 0x3000
	);
}

function trimmedSlice(s: string, start: number): string {
	let end = s.length;
	while (start < end && isFormatsWs(s.charCodeAt(start))) start++;
	while (end > start && isFormatsWs(s.charCodeAt(end - 1))) end--;
	return s.slice(start, end);
}

export function stackFormats(template: string): Formats | null {
	const codecs: string[] = [];
	const exts: string[] = [];
	const payloads = new Set<string>();
	const ids = new Set<string>();
	for (const media of parseSdp(template).medias) {
		if (media.kind !== 'audio' && media.kind !== 'video') continue;
		const maps = new Map<string, string>();
		for (const value of all(media.attributes, 'rtpmap')) {
			const at = value.indexOf(' ');
			if (at !== -1) maps.set(value.slice(0, at), trimmedSlice(value, at + 1));
		}
		const parameters = new Map<string, string>();
		for (const value of all(media.attributes, 'fmtp')) {
			const at = value.indexOf(' ');
			if (at !== -1)
				parameters.set(value.slice(0, at), trimmedSlice(value, at + 1));
		}
		for (const pt of media.formats) {
			const map = maps.get(pt);
			if (!map || payloads.has(pt)) continue;
			const slash1 = map.indexOf('/');
			const name = slash1 === -1 ? map : map.slice(0, slash1);
			if (NOT_CARRIED.size > 0 && NOT_CARRIED.has(name.toLowerCase())) continue;
			let clock = '';
			let channels = '';
			if (slash1 !== -1) {
				const slash2 = map.indexOf('/', slash1 + 1);
				if (slash2 === -1) {
					clock = map.slice(slash1 + 1);
				} else {
					clock = map.slice(slash1 + 1, slash2);
					const slash3 = map.indexOf('/', slash2 + 1);
					channels =
						slash3 === -1
							? map.slice(slash2 + 1)
							: map.slice(slash2 + 1, slash3);
				}
			}
			payloads.add(pt);
			codecs.push(
				`${pt},${name},${clock},${channels},${parameters.get(pt) ?? ''}`,
			);
		}
		for (const value of all(media.attributes, 'extmap')) {
			// `id[/direction] uri [attributes]`
			const s1 = value.indexOf(' ');
			if (s1 === -1) continue;
			const s2 = value.indexOf(' ', s1 + 1);
			const uri = s2 === -1 ? value.slice(s1 + 1) : value.slice(s1 + 1, s2);
			if (!uri) continue;
			const slash = value.indexOf('/');
			const number =
				slash === -1 || slash > s1 ? value.slice(0, s1) : value.slice(0, slash);
			if (ids.has(number)) continue;
			ids.add(number);
			exts.push(`${number}:${uri}`);
		}
	}
	if (!codecs.length) return null;
	let codecStr = codecs[0];
	for (let i = 1; i < codecs.length; i++) codecStr += '|' + codecs[i];
	let extStr = exts.length ? exts[0] : '';
	for (let i = 1; i < exts.length; i++) extStr += '|' + exts[i];
	return { codecs: codecStr, exts: extStr };
}

/** a payload a section negotiated */
export interface Payload {
	pt: number;
	/** the codec's name as SDP writes it (`opus`, `PCMU`, `VP8`) */
	name: string;
	/** the clock the stack counts the payload's frames in */
	clock: number;
	channels: number;
	/** the `a=fmtp` parameters, by name */
	parameters: Record<string, string>;
}

/** whether two negotiated payloads have identical fields and parameters */
export function samePayload(a: Payload, b: Payload): boolean {
	if (a === b) return true;
	if (
		a.pt !== b.pt ||
		a.name !== b.name ||
		a.clock !== b.clock ||
		a.channels !== b.channels
	)
		return false;
	const ap = a.parameters;
	const bp = b.parameters;
	if (ap === bp) return true;
	let aCount = 0;
	for (const k in ap) {
		if (!Object.prototype.hasOwnProperty.call(ap, k)) continue;
		if (
			!Object.prototype.hasOwnProperty.call(bp, k) ||
			ap[k] !== bp[k]
		)
			return false;
		aCount++;
	}
	let bCount = 0;
	for (const k in bp) {
		if (!Object.prototype.hasOwnProperty.call(bp, k)) continue;
		bCount++;
	}
	return aCount === bCount;
}

/** an `a=fmtp` value's `name=value` parameters */
export function parseParameters(fmtp: string): Record<string, string> {
	const parameters: Record<string, string> = Object.create(null);
	const len = fmtp.length;
	let start = 0;
	while (start < len) {
		const semi = fmtp.indexOf(';', start);
		const end = semi === -1 ? len : semi;
		const at = fmtp.indexOf('=', start);
		if (at !== -1 && at < end) {
			let ks = start;
			let ke = at;
			while (ks < ke) {
				const c = fmtp.charCodeAt(ks);
				if (c !== 32 && (c < 9 || c > 13)) break;
				ks++;
			}
			while (ke > ks) {
				const c = fmtp.charCodeAt(ke - 1);
				if (c !== 32 && (c < 9 || c > 13)) break;
				ke--;
			}
			let vs = at + 1;
			let ve = end;
			while (vs < ve) {
				const c = fmtp.charCodeAt(vs);
				if (c !== 32 && (c < 9 || c > 13)) break;
				vs++;
			}
			while (ve > vs) {
				const c = fmtp.charCodeAt(ve - 1);
				if (c !== 32 && (c < 9 || c > 13)) break;
				ve--;
			}
			parameters[fmtp.slice(ks, ke)] = fmtp.slice(vs, ve);
		}
		if (semi === -1) break;
		start = semi + 1;
	}
	return parameters;
}

function parseUintSlice(s: string, start: number, end: number): number {
	const len = end - start;
	if (len <= 0 || len > 15) return Number(s.slice(start, end));
	let val = 0;
	for (let i = start; i < end; i++) {
		const c = s.charCodeAt(i);
		if (c < 48 || c > 57) return Number(s.slice(start, end));
		val = val * 10 + (c - 48);
	}
	return val;
}

/** the stack's `payloads` list (`pt,name,clock,channels,fmtp` entries) */
export function parsePayloads(list: string): Payload[] {
	if (!list) return [];
	const out: Payload[] = [];
	const len = list.length;
	let pos = 0;
	while (pos <= len) {
		const bar = list.indexOf('|', pos);
		const end = bar === -1 ? len : bar;
		if (pos < end) {
			const entry = list.slice(pos, end);
			const c1 = entry.indexOf(',');
			if (c1 === -1) {
				out.push({
					pt: Number(entry),
					name: '',
					clock: 0,
					channels: 1,
					parameters: parseParameters(''),
				});
			} else {
				const c2 = entry.indexOf(',', c1 + 1);
				const c3 = c2 === -1 ? -1 : entry.indexOf(',', c2 + 1);
				const c4 = c3 === -1 ? -1 : entry.indexOf(',', c3 + 1);
				const pt = parseUintSlice(entry, 0, c1);
				const name = entry.slice(c1 + 1, c2 === -1 ? entry.length : c2);
				const rawClock =
					c2 === -1
						? Number.NaN
						: parseUintSlice(entry, c2 + 1, c3 === -1 ? entry.length : c3);
				const rawChannels =
					c3 === -1
						? Number.NaN
						: parseUintSlice(entry, c3 + 1, c4 === -1 ? entry.length : c4);
				const fmtp = c4 === -1 ? '' : entry.slice(c4 + 1);
				out.push({
					pt,
					name,
					clock: Number.isFinite(rawClock) && rawClock >= 0 ? rawClock : 0,
					channels:
						Number.isFinite(rawChannels) && rawChannels > 0 ? rawChannels : 1,
					parameters: parseParameters(fmtp),
				});
			}
		}
		if (bar === -1) break;
		pos = bar + 1;
	}
	return out;
}
