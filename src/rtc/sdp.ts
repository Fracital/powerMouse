// SDP as the page reads it (docs/webrtc-over-wisp.md, section 6): the
// stack negotiates and writes its own SDP, and what the page gets is that
// state rendered in Chrome's shape, line for line, with the identifiers the
// wire uses (ufrag, pwd, fingerprint, mids, SCTP port) and the candidates
// the worker chose to show. What the page hands over for the remote side
// goes to the stack as it is, minus what the stack cannot read (a candidate
// at a name instead of an address, which the worker maps itself).
//
// A media section is written the way this browser writes one: the lines
// its own offer has (the template), in its order, for what the stack
// negotiated. The stack's SDP says which payloads, header extensions and
// sources the section has; the template says how Chrome lists them, which
// feedback each codec names and which lines stand around them; the worker
// says what the transceiver wants and what its sender is called.
import type { CodecCapability, Direction } from './protocol';

const MIME_SUBTYPE_CACHE = new Map<string, string>();
const MIME_SUBTYPE_CACHE_LIMIT = 64;

const UFRAG_RE = / ufrag \S+/;
function stripCandidateUfrag(candidate: string): string {
	const idx = candidate.indexOf(' ufrag ');
	if (idx === -1) return candidate;
	const len = candidate.length;
	let end = idx + 7;
	while (end < len) {
		const c = candidate.charCodeAt(end);
		if (c >= 128) return candidate.replace(UFRAG_RE, '');
		if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
			break;
		}
		end++;
	}
	if (end === idx + 7) return candidate.replace(UFRAG_RE, '');
	return candidate.slice(0, idx) + candidate.slice(end);
}

export interface Media {
	kind: string;
	port: string;
	protocol: string;
	formats: string[];
	connection: string | null;
	attributes: [name: string, value: string | null][];
}

export interface ParsedSdp {
	origin: string | null;
	session: [name: string, value: string | null][];
	medias: Media[];
	/** an answer to an offer that named no BUNDLE group names none either */
	ungrouped?: boolean;
	/** an answer to an offer of no section: the session's first lines alone */
	bare?: boolean;
}

export function parseSdp(text: string): ParsedSdp {
	const parsed: ParsedSdp = { origin: null, session: [], medias: [] };
	let media: Media | null = null;
	const len = text.length;
	let pos = 0;
	while (pos < len) {
		let nl = text.indexOf('\n', pos);
		if (nl === -1) nl = len;
		let end = nl;
		if (end > pos && text.charCodeAt(end - 1) === 13) end--;
		while (end > pos) {
			const code = text.charCodeAt(end - 1);
			if (
				code === 32 ||
				code === 9 ||
				code === 11 ||
				code === 12 ||
				code === 13
			) {
				end--;
			} else if (code > 127) {
				end = pos + text.slice(pos, end).trimEnd().length;
				break;
			} else {
				break;
			}
		}
		if (end - pos >= 2 && text.charCodeAt(pos + 1) === 61) {
			const type = text.charCodeAt(pos);
			if (type === 97) {
				const colon = text.indexOf(':', pos + 2);
				const target = media ? media.attributes : parsed.session;
				if (colon === -1 || colon >= end) {
					target.push([text.slice(pos + 2, end), null]);
				} else {
					target.push([text.slice(pos + 2, colon), text.slice(colon + 1, end)]);
				}
			} else if (type === 109) {
				const mStart = pos + 2;
				const sp1 = text.indexOf(' ', mStart);
				const kind =
					sp1 === -1 || sp1 >= end
						? text.slice(mStart, end)
						: text.slice(mStart, sp1);
				let port: string;
				let protocol: string;
				const formats: string[] = [];
				if (sp1 === -1 || sp1 >= end) {
					port = undefined as unknown as string;
					protocol = undefined as unknown as string;
				} else {
					const sp2 = text.indexOf(' ', sp1 + 1);
					port =
						sp2 === -1 || sp2 >= end
							? text.slice(sp1 + 1, end)
							: text.slice(sp1 + 1, sp2);
					if (sp2 === -1 || sp2 >= end) {
						protocol = undefined as unknown as string;
					} else {
						const sp3 = text.indexOf(' ', sp2 + 1);
						protocol =
							sp3 === -1 || sp3 >= end
								? text.slice(sp2 + 1, end)
								: text.slice(sp2 + 1, sp3);
						if (sp3 !== -1 && sp3 < end) {
							let fStart = sp3 + 1;
							while (fStart <= end) {
								const sp = text.indexOf(' ', fStart);
								if (sp === -1 || sp >= end) {
									formats.push(text.slice(fStart, end));
									break;
								}
								formats.push(text.slice(fStart, sp));
								fStart = sp + 1;
							}
						}
					}
				}
				media = {
					kind,
					port,
					protocol,
					formats,
					connection: null,
					attributes: [],
				};
				parsed.medias.push(media);
			} else if (type === 111 && !media) {
				parsed.origin = text.slice(pos + 2, end);
			} else if (type === 99 && media) {
				media.connection = text.slice(pos + 2, end);
			}
		}
		pos = nl + 1;
	}
	return parsed;
}

export function first(
	attributes: [string, string | null][],
	name: string,
): string | null {
	for (let i = 0; i < attributes.length; i++) {
		const entry = attributes[i];
		if (entry[0] === name) return entry[1];
	}
	return null;
}
export function all(
	attributes: [string, string | null][],
	name: string,
): string[] {
	const out: string[] = [];
	for (let i = 0; i < attributes.length; i++) {
		const entry = attributes[i];
		if (entry[0] === name && entry[1] !== null) out.push(entry[1]);
	}
	return out;
}

/** the fields of a `candidate:` value: foundation, component, protocol, priority, address, port, type */
export interface CandidateFields {
	foundation: string;
	component: string;
	protocol: string;
	priority: string;
	address: string;
	port: string;
	type: string;
	rest: string[];
}
export function candidateFields(value: string): CandidateFields | null {
	const len = value.length;
	const s0 = value.startsWith('candidate:') ? 10 : 0;
	const e0 = value.indexOf(' ', s0);
	if (e0 === -1) return null;
	const s1 = e0 + 1;
	const e1 = value.indexOf(' ', s1);
	if (e1 === -1) return null;
	const s2 = e1 + 1;
	const e2 = value.indexOf(' ', s2);
	if (e2 === -1) return null;
	const s3 = e2 + 1;
	const e3 = value.indexOf(' ', s3);
	if (e3 === -1) return null;
	const s4 = e3 + 1;
	const e4 = value.indexOf(' ', s4);
	if (e4 === -1) return null;
	const s5 = e4 + 1;
	const e5 = value.indexOf(' ', s5);
	if (e5 === -1) return null;
	const s6 = e5 + 1;
	const e6 = value.indexOf(' ', s6);
	if (
		e6 !== s6 + 3 ||
		value.charCodeAt(s6) !== 116 ||
		value.charCodeAt(s6 + 1) !== 121 ||
		value.charCodeAt(s6 + 2) !== 112
	)
		return null;
	const s7 = e6 + 1;
	const e7 = value.indexOf(' ', s7);
	const type = e7 === -1 ? value.slice(s7) : value.slice(s7, e7);
	const rest: string[] = [];
	if (e7 !== -1) {
		let pos = e7 + 1;
		for (;;) {
			const next = value.indexOf(' ', pos);
			if (next === -1) {
				rest.push(pos === len ? '' : value.slice(pos));
				break;
			}
			rest.push(value.slice(pos, next));
			pos = next + 1;
		}
	}
	return {
		foundation: value.slice(s0, e0),
		component: value.slice(s1, e1),
		protocol: value.slice(s2, e2),
		priority: value.slice(s3, e3),
		address: value.slice(s4, e4),
		port: value.slice(s5, e5),
		type,
		rest,
	};
}
export function candidateLine(fields: CandidateFields): string {
	let line = `candidate:${fields.foundation} ${fields.component} ${fields.protocol} ${fields.priority} ${fields.address} ${fields.port} typ ${fields.type}`;
	for (let i = 0; i < fields.rest.length; i++) line += ' ' + fields.rest[i];
	return line;
}

export function isIPv4(host: string): boolean {
	const len = host.length;
	let pos = 0;
	for (let i = 0; i < 4; i++) {
		const start = pos;
		let digits = 0;
		let val = 0;
		while (pos < len) {
			const c = host.charCodeAt(pos);
			if (c < 48 || c > 57) break;
			if (++digits > 3) return false;
			val = val * 10 + (c - 48);
			pos++;
		}
		if (digits === 0 || val > 255) return false;
		if (digits > 1 && host.charCodeAt(start) === 48) return false;
		if (i < 3) {
			if (pos >= len || host.charCodeAt(pos) !== 46) return false;
			pos++;
		}
	}
	return pos === len;
}
export const isAddress = (host: string) =>
	isIPv4(host) || (host.includes(':') && /^[0-9a-fA-F:.]+$/.test(host));

/** what the renderer takes besides the stack's SDP */
export interface RenderOptions {
	sessionId: string;
	version: number;
	/** `candidate:...` values to show, in the order they were gathered */
	candidates: string[];
	/** the stack's ICE and DTLS parameters, when the SDP does not carry them per section */
	ufrag: string;
	pwd: string;
	fingerprint: string;
	/** this browser's own offer: the shape of its media sections */
	template?: ParsedSdp | null;
	/** the description is an offer: it leaves the DTLS roles open, whatever they are */
	offer?: boolean;
	/** the offer this description answers */
	answers?: ParsedSdp | null;
	/** the name every source of the connection is listed under */
	cname?: string;
	/** how each media section is written, by mid */
	sections?: Map<string, SectionStyle>;
}

/** what the worker knows of a media section that the stack's SDP does not say */
export interface SectionStyle {
	/** the direction the description states */
	direction: Direction;
	/**
	 * What the section's sender is called (`a=msid`): Chrome names it once
	 * the transceiver wants to send, and from then on whatever the
	 * direction; null for one that never has
	 */
	sender: { streams: string[]; track: string } | null;
	/** the sources the sender sends from, and their `a=ssrc-group` values */
	ssrcs: string[];
	groups: string[];
	/** the header extensions the section last agreed on, by URI; null before it has */
	exts: Set<string> | null;
	/** the transceiver's codec preferences (setCodecPreferences), empty for none */
	codecs?: CodecCapability[];
	/** an answer rejects the section: none of the codecs preferred was offered */
	rejected?: boolean;
	/** Chrome 152's way with them (protocol.ts, codecPreferences) */
	legacy?: boolean;
	/**
	 * The simulcast layers the sender sends, by rid, and those the page
	 * turned off: Chrome names them with `a=rid` and `a=simulcast` lines
	 * (a paused one with `~`) in place of its sources
	 */
	rids?: string[];
	paused?: Set<string>;
	/** an offer before any answer has the layer extensions (LAYER_EXTENSIONS) only for this */
	layered?: boolean;
}

/**
 * The header extensions Chrome 157 offers for a video sender made with
 * simulcast layers or a scalabilityMode and for no other, and answers
 * when offered: the dependency descriptor and the video layers allocation
 */
const LAYER_EXTENSIONS = /dependency-descriptor|layers-allocation/;

const CRLF = '\r\n';

/**
 * The stack's SDP in Chrome's shape. The m-sections keep the stack's order
 * and content; the session header, the attribute order within a section
 * and the candidate lines are Chrome's.
 */
export function renderChrome(
	parsed: ParsedSdp,
	options: RenderOptions,
): string {
	const lines: string[] = [];
	lines.push('v=0');
	lines.push(`o=- ${options.sessionId} ${options.version} IN IP4 127.0.0.1`);
	lines.push('s=-');
	lines.push('t=0 0');
	const medias = parsed.medias;
	const sections = options.sections;
	let rejected: Set<string> | null = null;
	let group = first(parsed.session, 'group');
	if (group !== null) {
		if (sections) {
			for (let i = 0; i < medias.length; i++) {
				const mid = first(medias[i].attributes, 'mid') ?? '';
				if (sections.get(mid)?.rejected) {
					if (!rejected) rejected = new Set();
					rejected.add(mid);
				}
			}
		}
	} else {
		let midsText = '';
		for (let i = 0; i < medias.length; i++) {
			const mid = first(medias[i].attributes, 'mid') ?? '';
			if (sections?.get(mid)?.rejected) {
				if (!rejected) rejected = new Set();
				rejected.add(mid);
			}
			midsText = i === 0 ? mid : `${midsText} ${mid}`;
		}
		group = `BUNDLE ${midsText}`;
	}
	// an answer that rejects a section takes it out of the group, and
	// writes the group when that leaves it empty
	if (rejected) {
		let nextGroup = '';
		let firstWord = true;
		let pos = 0;
		const gLen = group.length;
		while (pos <= gLen) {
			const sp = group.indexOf(' ', pos);
			const word = sp === -1 ? group.slice(pos) : group.slice(pos, sp);
			if (!rejected.has(word)) {
				nextGroup = firstWord ? word : `${nextGroup} ${word}`;
				firstWord = false;
			}
			if (sp === -1) break;
			pos = sp + 1;
		}
		group = nextGroup;
	}
	// no section left in the bundle (none at all, or each one stopped), or
	// an answer to an offer that had no group: no line
	if (!parsed.ungrouped && (group.trim() !== 'BUNDLE' || rejected !== null))
		lines.push(`a=group:${group}`);
	if (!parsed.bare) lines.push('a=extmap-allow-mixed');
	// the streams the description's senders are in, in name order
	const streams = new Set<string>();
	for (const media of parsed.medias) {
		const style = options.sections?.get(first(media.attributes, 'mid') ?? '');
		if (style?.sender && media.port !== '0')
			for (const stream of style.sender.streams) streams.add(stream);
	}
	let msidLine = 'a=msid-semantic: WMS';
	if (streams.size === 1) {
		for (const stream of streams) msidLine += ` ${stream}`;
	} else if (streams.size > 1) {
		const sorted = new Array<string>(streams.size);
		let si = 0;
		let isSorted = true;
		for (const stream of streams) {
			if (si > 0 && stream < sorted[si - 1]) isSorted = false;
			sorted[si++] = stream;
		}
		if (!isSorted) sorted.sort();
		for (let i = 0; i < sorted.length; i++) msidLine += ` ${sorted[i]}`;
	}
	lines.push(msidLine);
	// How the answered offer names what it sends: Chrome answers `a=msid`
	// lines with `a=msid` lines alone, and an offer that has the names
	// only on its `a=ssrc` lines the same way; its own offers have both.
	const theirs = options.answers?.medias ?? [];
	const onLines = theirs.some((media) => first(media.attributes, 'msid'));
	const onSources = theirs.some((media) =>
		all(media.attributes, 'ssrc').some((value) => value.includes(' msid:')),
	);
	const names = options.answers
		? { line: onLines || !onSources, source: !onLines && onSources }
		: { line: true, source: true };
	for (const media of parsed.medias) {
		// the port and the connection address are the default candidate's;
		// a stopped section has no port
		const preferred = defaultCandidate(options.candidates);
		const mid = first(media.attributes, 'mid') ?? '';
		const style = options.sections?.get(mid);
		const model = options.template?.medias.find(
			(section) => section.kind === media.kind,
		);
		const shape =
			style && model
				? shaped(
						media,
						model,
						style,
						theirs.find(
							(section) => first(section.attributes, 'mid') === mid,
						) ?? null,
						names,
						options.cname ?? '',
					)
				: null;
		const fmts = shape?.formats ?? media.formats;
		let fmtStr = fmts.length ? fmts[0] : '';
		for (let i = 1; i < fmts.length; i++) fmtStr += ' ' + fmts[i];
		lines.push(
			`m=${media.kind} ${media.port === '0' || style?.rejected ? '0' : (preferred?.port ?? media.port)} ${media.protocol} ${fmtStr}`,
		);
		lines.push(
			preferred
				? `c=IN IP${preferred.address.includes(':') ? 6 : 4} ${preferred.address}`
				: 'c=IN IP4 0.0.0.0',
		);
		if (media.kind !== 'application') lines.push('a=rtcp:9 IN IP4 0.0.0.0');
		// a candidate in a description carries no ufrag: the section's is its
		for (const candidate of options.candidates)
			lines.push(`a=${stripCandidateUfrag(candidate)}`);
		const own = (name: string) =>
			first(media.attributes, name) ?? first(parsed.session, name);
		lines.push(`a=ice-ufrag:${own('ice-ufrag') ?? options.ufrag}`);
		lines.push(`a=ice-pwd:${own('ice-pwd') ?? options.pwd}`);
		lines.push('a=ice-options:trickle');
		lines.push(`a=fingerprint:${own('fingerprint') ?? options.fingerprint}`);
		lines.push(
			`a=setup:${options.offer ? 'actpass' : (own('setup') ?? 'actpass')}`,
		);
		lines.push(`a=mid:${first(media.attributes, 'mid') ?? ''}`);
		if (media.kind === 'application') {
			lines.push(
				`a=sctp-port:${first(media.attributes, 'sctp-port') ?? '5000'}`,
			);
			lines.push(
				`a=max-message-size:${first(media.attributes, 'max-message-size') ?? '262144'}`,
			);
		} else if (shape) lines.push(...shape.lines);
		else {
			// no template (a browser that would not make one): the stack's
			// own lines for what Chrome lists next
			const attrs = media.attributes;
			for (let i = 0; i < attrs.length; i++) {
				const entry = attrs[i];
				const name = entry[0];
				if (isRenderedSdpAttr(name)) continue;
				const value = entry[1];
				lines.push(value === null ? `a=${name}` : `a=${name}:${value}`);
			}
		}
	}
	if (!lines.length) return CRLF;
	let out = lines[0];
	for (let i = 1; i < lines.length; i++) out += CRLF + lines[i];
	return out + CRLF;
}

/** a section's payloads: each one's `a=rtpmap`, `a=fmtp` and `a=rtcp-fb` values */
interface Payloads {
	map: Map<string, string>;
	fmtp: Map<string, string>;
	/** the feedback listed with the payload, after its `a=rtpmap` */
	fb: Map<string, string[]>;
	/** the feedback listed before any payload (Chrome 152 lists `rrtr` there) */
	lead: Map<string, string[]>;
}
function payloadsOf(media: Media): Payloads {
	const out: Payloads = {
		map: new Map(),
		fmtp: new Map(),
		fb: new Map(),
		lead: new Map(),
	};
	let mapped = false;
	const attrs = media.attributes;
	for (let i = 0; i < attrs.length; i++) {
		const entry = attrs[i];
		const name = entry[0];
		if (name !== 'rtpmap' && name !== 'fmtp' && name !== 'rtcp-fb') continue;
		const value = entry[1];
		const at = value?.indexOf(' ') ?? -1;
		if (value === null || at === -1) continue;
		const pt = value.slice(0, at);
		const rest = value.slice(at + 1);
		if (name === 'rtpmap') {
			out.map.set(pt, rest);
			mapped = true;
		} else if (name === 'fmtp') out.fmtp.set(pt, rest);
		else {
			const into = mapped ? out.fb : out.lead;
			const list = into.get(pt);
			if (list) list.push(rest);
			else into.set(pt, [rest]);
		}
	}
	return out;
}

/** the attributes of a media section that `shaped` and the renderer write by rule */
function isShapedAttr(name: string): boolean {
	switch (name) {
		case 'ice-ufrag':
		case 'ice-pwd':
		case 'ice-options':
		case 'fingerprint':
		case 'setup':
		case 'mid':
		case 'candidate':
		case 'end-of-candidates':
		case 'rtcp':
		case 'extmap':
		case 'sendrecv':
		case 'sendonly':
		case 'recvonly':
		case 'inactive':
		case 'msid':
		case 'rtcp-mux':
		case 'rtpmap':
		case 'rtcp-fb':
		case 'fmtp':
		case 'ssrc':
		case 'ssrc-group':
			return true;
		default:
			return false;
	}
}

/**
 * The template's payload for a payload of the stack's: the same number
 * where the peer did not renumber it, else one of the same codec
 */
function twinOf(own: Payloads, browser: Payloads) {
	const twins = new Map<string, string | null>();
	return (pt: string) => {
		const cached = twins.get(pt);
		if (cached !== undefined) return cached === null ? undefined : cached;
		const map = own.map.get(pt)?.toLowerCase();
		const mlen = map?.length ?? -1;
		const m0 = mlen > 0 ? map!.charCodeAt(0) : -1;
		let found: string | undefined;
		if (map !== undefined) {
			for (const [candidate, value] of browser.map) {
				if (value.length !== mlen) continue;
				if (
					value !== map &&
					((value.charCodeAt(0) | 32) !== m0 || value.toLowerCase() !== map)
				)
					continue;
				if (candidate === pt) {
					found = candidate;
					break;
				}
				if (
					found === undefined ||
					browser.fmtp.get(candidate) === own.fmtp.get(pt)
				)
					found = candidate;
			}
		}
		twins.set(pt, found === undefined ? null : found);
		return found;
	};
}

/** two format lines' parameters are the same, whatever their order */
function sameParameters(a: string | undefined, b: string | undefined) {
	if (a === b) return true;
	const read = (line = '') => {
		if (!line) return '';
		let semi = line.indexOf(';');
		if (semi === -1) return line.trim();
		const parts: string[] = [];
		let start = 0;
		for (;;) {
			const seg = semi === -1 ? line.slice(start) : line.slice(start, semi);
			if (seg) parts.push(seg.trim());
			if (semi === -1) break;
			start = semi + 1;
			semi = line.indexOf(';', start);
		}
		if (parts.length <= 1) return parts[0] ?? '';
		let sorted = true;
		for (let i = 1; i < parts.length; i++) {
			if (parts[i] < parts[i - 1]) {
				sorted = false;
				break;
			}
		}
		if (!sorted) parts.sort();
		let out = parts[0];
		for (let i = 1; i < parts.length; i++) out += ';' + parts[i];
		return out;
	};
	return read(a) === read(b);
}

function isAptWs(c: number): boolean {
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

function parseApt(fmtp: string): string | null {
	const len = fmtp.length;
	let pos = 0;
	while (pos < len) {
		const idx = fmtp.indexOf('apt=', pos);
		if (idx === -1) return null;
		let j = idx - 1;
		while (j >= 0 && isAptWs(fmtp.charCodeAt(j))) j--;
		if (j < 0 || fmtp.charCodeAt(j) === 59) {
			const start = idx + 4;
			let end = start;
			while (end < len) {
				const d = fmtp.charCodeAt(end);
				if (d < 48 || d > 57) break;
				end++;
			}
			if (end > start) return fmtp.slice(start, end);
		}
		pos = idx + 4;
	}
	return null;
}

/**
 * The payloads of `formats` a transceiver's codec preferences keep, in
 * their order, as Chrome writes them (measured on 152 and 156): a codec
 * where its preference is, retransmission only when one is preferred and
 * then right after each codec it repeats, redundant audio (in Chrome 156)
 * only with the codec it carries. Empty when nothing is kept. A payload is matched by
 * its lines, which the stack took from the template, as the capabilities
 * were.
 */
function preferredFormats(
	formats: string[],
	own: Payloads,
	fmtpOf: (pt: string) => string | undefined,
	kind: string,
	codecs: CodecCapability[],
	legacy = false,
): string[] {
	const nameOf = (pt: string) => {
		const mapped = own.map.get(pt) ?? '';
		const slash = mapped.indexOf('/');
		return (slash === -1 ? mapped : mapped.slice(0, slash)).toLowerCase();
	};
	const subtype = (codec: CodecCapability) => {
		const mime = codec.mimeType;
		let sub = MIME_SUBTYPE_CACHE.get(mime);
		if (sub === undefined) {
			sub = mime.slice(mime.indexOf('/') + 1).toLowerCase();
			if (MIME_SUBTYPE_CACHE.size < MIME_SUBTYPE_CACHE_LIMIT) {
				MIME_SUBTYPE_CACHE.set(mime, sub);
			}
		}
		return sub;
	};
	const describes = (pt: string, codec: CodecCapability, sub: string) => {
		const mapped = own.map.get(pt) ?? '';
		const s1 = mapped.indexOf('/');
		const len = s1 === -1 ? mapped.length : s1;
		if (len !== sub.length) return false;
		for (let i = 0; i < len; i++) {
			const a = mapped.charCodeAt(i);
			const b = sub.charCodeAt(i);
			if (a !== b && (a < 65 || a > 90 || (a | 32) !== b)) return false;
		}
		const s2 = s1 === -1 ? -1 : mapped.indexOf('/', s1 + 1);
		const clock =
			s1 === -1
				? undefined
				: s2 === -1
					? mapped.slice(s1 + 1)
					: mapped.slice(s1 + 1, s2);
		if (Number(clock) !== codec.clockRate) return false;
		const channels = s2 === -1 ? undefined : mapped.slice(s2 + 1);
		if (
			(kind === 'audio' ? Number(channels || 1) : undefined) !== codec.channels
		)
			return false;
		// the capabilities give these no format line: theirs names a payload
		if (sub === 'rtx' || sub === 'red') return true;
		return sameParameters(fmtpOf(pt), codec.sdpFmtpLine);
	};
	const kept: string[] = [];
	let wantsRtx = false;
	for (let ci = 0; ci < codecs.length; ci++) {
		const codec = codecs[ci];
		const sub = subtype(codec);
		if (sub === 'rtx') wantsRtx = true;
		for (let fi = 0; fi < formats.length; fi++) {
			const pt = formats[fi];
			if (
				nameOf(pt) !== 'rtx' &&
				!kept.includes(pt) &&
				describes(pt, codec, sub)
			) {
				kept.push(pt);
			}
		}
	}
	// Chrome 152 keeps redundant audio whatever it carries; 156 drops it
	// with the codec it carries
	const chosen = legacy
		? kept
		: kept.filter((pt) => {
				if (nameOf(pt) !== 'red') return true;
				const raw = own.fmtp.get(pt);
				if (raw === undefined) return true;
				const slash = raw.indexOf('/');
				const carried = slash === -1 ? raw : raw.slice(0, slash);
				return kept.includes(carried);
			});
	if (!wantsRtx) return chosen;
	const rtxByApt = new Map<string, string[]>();
	for (let i = 0; i < formats.length; i++) {
		const repair = formats[i];
		if (nameOf(repair) !== 'rtx') continue;
		const apt = parseApt(own.fmtp.get(repair) ?? '');
		if (apt === null) continue;
		let list = rtxByApt.get(apt);
		if (!list) {
			list = [];
			rtxByApt.set(apt, list);
		}
		list.push(repair);
	}
	const out: string[] = [];
	for (let i = 0; i < chosen.length; i++) {
		const pt = chosen[i];
		out.push(pt);
		const repairs = rtxByApt.get(pt);
		if (repairs) {
			for (let j = 0; j < repairs.length; j++) out.push(repairs[j]);
		}
	}
	return out;
}

/**
 * An answer with these preferences rejects the stack's section: none of
 * them was offered. `model` is the template's section of its kind.
 */
export function rejects(
	media: Media,
	model: Media | undefined,
	codecs: CodecCapability[] | undefined,
): boolean {
	if (!codecs?.length) return false;
	const own = payloadsOf(media);
	const browser = model ? payloadsOf(model) : own;
	const twin = twinOf(own, browser);
	const fmtpOf = (pt: string) => {
		const like = twin(pt);
		return like === undefined ? own.fmtp.get(pt) : browser.fmtp.get(like);
	};
	return !preferredFormats(media.formats, own, fmtpOf, media.kind, codecs)
		.length;
}

/**
 * A media section's payload list and the lines after `a=mid`, as Chrome
 * writes them. `media` is the stack's section, `model` the template's of
 * the same kind, `offered` the section of the offer this one answers.
 *
 * - Header extensions: the template's, in its order, under the ids the
 *   stack has them at (an answer uses the offer's ids), and after a
 *   negotiation only the ones it agreed on.
 * - Payloads: an offer lists them in the stack's order with redundant
 *   audio after the codec it carries (the stack lists it before), an answer
 *   in the offer's order. Each one's feedback is what the template names
 *   for that codec, and in an answer what the offer names too; a format
 *   line is written where the template has one.
 * - The lines the template has besides (`a=rtcp-rsize`, `a=rtcp-xr`): all
 *   of them in an offer, the ones the offer has in an answer.
 * - The sender: its `a=msid` and `a=ssrc` lines, under the connection's
 *   cname.
 */
function shaped(
	media: Media,
	model: Media,
	style: SectionStyle,
	offered: Media | null,
	names: { line: boolean; source: boolean },
	cname: string,
): { formats: string[]; lines: string[] } {
	const lines: string[] = [];
	const own = payloadsOf(media);
	const browser = payloadsOf(model);
	const theirs = offered && payloadsOf(offered);
	const ids = new Map<string, string>();
	for (const value of all(media.attributes, 'extmap')) {
		const s1 = value.indexOf(' ');
		if (s1 === -1) continue;
		const s2 = value.indexOf(' ', s1 + 1);
		const uri = s2 === -1 ? value.slice(s1 + 1) : value.slice(s1 + 1, s2);
		if (uri) {
			const slash = value.indexOf('/');
			ids.set(
				uri,
				slash === -1 || slash > s1 ? value.slice(0, s1) : value.slice(0, slash),
			);
		}
	}
	for (const value of all(model.attributes, 'extmap')) {
		const s1 = value.indexOf(' ');
		if (s1 === -1) continue;
		const s2 = value.indexOf(' ', s1 + 1);
		const uri = s2 === -1 ? value.slice(s1 + 1) : value.slice(s1 + 1, s2);
		const id = ids.get(uri);
		if (
			id !== undefined &&
			(style.exts
				? style.exts.has(uri)
				: offered || style.layered || !LAYER_EXTENSIONS.test(uri))
		)
			lines.push(`a=extmap:${id} ${uri}`);
	}
	lines.push(`a=${style.direction}`);
	const sender = style.sender;
	if (sender && names.line)
		for (const stream of sender.streams.length ? sender.streams : ['-'])
			lines.push(`a=msid:${stream} ${sender.track}`);
	lines.push('a=rtcp-mux');
	const modelAttrs = model.attributes;
	for (let i = 0; i < modelAttrs.length; i++) {
		const entry = modelAttrs[i];
		const name = entry[0];
		if (isShapedAttr(name)) continue;
		const value = entry[1];
		if (
			offered &&
			!offered.attributes.some(([key, said]) => key === name && said === value)
		)
			continue;
		lines.push(value === null ? `a=${name}` : `a=${name}:${value}`);
	}

	// the payloads, in Chrome's order
	const isRed = (pt: string): boolean => {
		const m = own.map.get(pt);
		return (
			m !== undefined &&
			m.length >= 4 &&
			(m.charCodeAt(0) | 32) === 114 &&
			(m.charCodeAt(1) | 32) === 101 &&
			(m.charCodeAt(2) | 32) === 100 &&
			m.charCodeAt(3) === 47
		);
	};
	let formats: string[];
	if (offered) {
		if (media.formats.length <= 16) {
			formats = offered.formats.filter((pt) => media.formats.includes(pt));
		} else {
			const taken = new Set(media.formats);
			formats = offered.formats.filter((pt) => taken.has(pt));
		}
		for (const pt of media.formats) if (!formats.includes(pt)) formats.push(pt);
	} else {
		let after: Map<string, string> | null = null;
		for (const pt of media.formats) {
			if (!isRed(pt)) continue;
			const raw = own.fmtp.get(pt);
			if (raw === undefined) continue;
			const slash = raw.indexOf('/');
			const carried = slash === -1 ? raw : raw.slice(0, slash);
			if (media.formats.includes(carried)) {
				(after ??= new Map()).set(carried, pt);
			}
		}
		if (after === null) {
			formats = media.formats.slice();
		} else {
			const moved = new Set(after.values());
			formats = [];
			for (const pt of media.formats) {
				if (moved.has(pt)) continue;
				formats.push(pt);
				const red = after.get(pt);
				if (red !== undefined) formats.push(red);
			}
		}
	}
	const twin = twinOf(own, browser);
	// What the transceiver prefers, in its order. An answer that has none
	// of it rejects the section: its m= line lists the preferred codecs as
	// this browser numbers them, and no line says more of them.
	let listed = true;
	// a stopped section is offered with every codec, whatever is preferred
	if (style.codecs?.length && (media.port !== '0' || style.rejected)) {
		const chosen = preferredFormats(
			formats,
			own,
			(pt) => {
				const like = twin(pt);
				return like === undefined ? own.fmtp.get(pt) : browser.fmtp.get(like);
			},
			media.kind,
			style.codecs,
			style.legacy,
		);
		if (chosen.length) formats = chosen;
		else if (style.rejected) {
			formats = preferredFormats(
				model.formats,
				browser,
				(pt) => browser.fmtp.get(pt),
				media.kind,
				style.codecs,
				style.legacy,
			);
			listed = false;
		}
	}
	const named = (pt: string, value: string) =>
		!theirs ||
		[pt, '*'].some(
			(key) =>
				theirs.lead.get(key)?.includes(value) ||
				theirs.fb.get(key)?.includes(value),
		);
	for (const pt of listed ? formats : [])
		for (const value of browser.lead.get(twin(pt) ?? '') ?? [])
			if (named(pt, value)) lines.push(`a=rtcp-fb:${pt} ${value}`);
	for (const pt of listed ? formats : []) {
		const like = twin(pt);
		const map = like === pt ? browser.map.get(pt) : own.map.get(pt);
		if (map === undefined) continue;
		lines.push(`a=rtpmap:${pt} ${map}`);
		const fbList = like === undefined ? own.fb.get(pt) : browser.fb.get(like);
		if (fbList) {
			for (let i = 0; i < fbList.length; i++) {
				const value = fbList[i];
				if (like === undefined || named(pt, value))
					lines.push(`a=rtcp-fb:${pt} ${value}`);
			}
		}
		const fmtp = like === pt ? browser.fmtp.get(pt) : own.fmtp.get(pt);
		if (fmtp !== undefined && (like === undefined || browser.fmtp.has(like)))
			lines.push(`a=fmtp:${pt} ${fmtp}`);
	}
	if (sender && style.rids?.length) {
		let sim = '';
		for (let i = 0; i < style.rids.length; i++) {
			const rid = style.rids[i];
			lines.push(`a=rid:${rid} send`);
			const entry = style.paused?.has(rid) ? `~${rid}` : rid;
			sim = i === 0 ? entry : `${sim};${entry}`;
		}
		lines.push(`a=simulcast:send ${sim}`);
	} else if (sender) {
		for (const group of style.groups) lines.push(`a=ssrc-group:${group}`);
		for (const ssrc of style.ssrcs) {
			lines.push(`a=ssrc:${ssrc} cname:${cname}`);
			if (names.source)
				lines.push(
					`a=ssrc:${ssrc} msid:${sender.streams[0] ?? '-'} ${sender.track}`,
				);
		}
	}
	return { formats, lines };
}

/**
 * The candidate Chrome writes into the `m=` and `c=` lines: the first UDP
 * one of the most indirect type (relay, then reflexive, then host), IPv4
 * before IPv6; one at a name gives none (port 9 at 0.0.0.0)
 */
function defaultCandidate(
	candidates: string[],
): { address: string; port: string } | null {
	const RANK: Record<string, number> = {
		host: 1,
		srflx: 2,
		prflx: 2,
		relay: 3,
	};
	let best: CandidateFields | null = null;
	for (const candidate of candidates) {
		const fields = candidateFields(candidate);
		if (!fields) continue;
		const proto = fields.protocol;
		if (
			proto.length !== 3 ||
			(proto.charCodeAt(0) | 32) !== 117 ||
			(proto.charCodeAt(1) | 32) !== 100 ||
			(proto.charCodeAt(2) | 32) !== 112
		)
			continue;
		if (fields.component !== '1') continue;
		const rank = RANK[fields.type] ?? 0;
		const bestRank = best ? (RANK[best.type] ?? 0) : -1;
		if (
			rank > bestRank ||
			(rank === bestRank &&
				best!.address.includes(':') &&
				!fields.address.includes(':'))
		)
			best = fields;
	}
	if (!best || !isAddress(best.address)) return null;
	return { address: best.address, port: best.port };
}

/** the attributes the renderer writes itself */
function isRenderedSdpAttr(name: string): boolean {
	switch (name) {
		case 'ice-ufrag':
		case 'ice-pwd':
		case 'ice-options':
		case 'fingerprint':
		case 'setup':
		case 'mid':
		case 'candidate':
		case 'end-of-candidates':
		case 'sctp-port':
		case 'max-message-size':
			return true;
		default:
			return false;
	}
}

/**
 * A remote description without its candidate lines, and those lines: the
 * worker adds each one itself, when the connection may check it (a browser
 * checks nothing before it has a local description) and by its own mapping
 * when it is at a name (an mDNS name of another browser, or one of a
 * proxied document of this browser), which the stack cannot read.
 */
export function stripCandidates(sdp: string): {
	sdp: string;
	candidates: string[];
} {
	const candidates: string[] = [];
	if (!sdp.includes('a=candidate:')) {
		if (!sdp.includes('\n')) return { sdp, candidates };
		// Only fast-path when every '\n' is already preceded by '\r'.
		let allCrlf = true;
		let pos = 0;
		while ((pos = sdp.indexOf('\n', pos)) !== -1) {
			if (pos === 0 || sdp.charCodeAt(pos - 1) !== 13) {
				allCrlf = false;
				break;
			}
			pos++;
		}
		if (allCrlf) return { sdp, candidates };
	}
	const out: string[] = [];
	const len = sdp.length;
	let start = 0;
	while (start <= len) {
		const nl = sdp.indexOf('\n', start);
		const lineEnd =
			nl === -1
				? len
				: nl > start && sdp.charCodeAt(nl - 1) === 13
					? nl - 1
					: nl;
		const raw = sdp.slice(start, lineEnd);
		if (raw.startsWith('a=candidate:')) candidates.push(raw.slice(2).trim());
		else out.push(raw);
		if (nl === -1) break;
		start = nl + 1;
	}
	let joined = out.length ? out[0] : '';
	for (let i = 1; i < out.length; i++) joined += CRLF + out[i];
	return { sdp: joined, candidates };
}

/**
 * A remote offer as the stack reads it. Chrome takes an offer whose
 * sections have no name (each is named by its position), one that names no
 * BUNDLE group, and a data section over TCP/DTLS/SCTP, and its answer
 * mirrors the last two; the stack reads none of the three. Null for an
 * offer of no section at all, which is not the stack's to answer.
 */
export function offerForStack(
	offer: string,
): { sdp: string; grouped: boolean; protocols: (string | null)[] } | null {
	let lines: string[];
	if (offer.indexOf('\r') === -1) {
		lines = offer.split('\n');
	} else {
		lines = [];
		let start = 0;
		for (;;) {
			const nl = offer.indexOf('\n', start);
			if (nl === -1) {
				lines.push(offer.slice(start));
				break;
			}
			const end = nl > start && offer.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
			lines.push(offer.slice(start, end));
			start = nl + 1;
		}
	}
	const starts: number[] = [];
	for (let at = 0; at < lines.length; at++)
		if (lines[at].startsWith('m=')) starts.push(at);
	if (!starts.length) return null;
	const protocols: (string | null)[] = [];
	const mids: string[] = [];
	const rejected: boolean[] = [];
	// from the last section to the first: an inserted line moves none before it
	for (let index = starts.length - 1; index >= 0; index--) {
		const start = starts[index];
		const end = starts[index + 1] ?? lines.length;
		const mLine = lines[start];
		const sp0 = mLine.indexOf(' ');
		const sp1 = sp0 === -1 ? -1 : mLine.indexOf(' ', sp0 + 1);
		const sp2 = sp1 === -1 ? -1 : mLine.indexOf(' ', sp1 + 1);
		const f0 = sp0 === -1 ? mLine : mLine.slice(0, sp0);
		const f1 =
			sp0 === -1
				? ''
				: sp1 === -1
					? mLine.slice(sp0 + 1)
					: mLine.slice(sp0 + 1, sp1);
		const f2 =
			sp1 === -1
				? ''
				: sp2 === -1
					? mLine.slice(sp1 + 1)
					: mLine.slice(sp1 + 1, sp2);
		rejected[index] = f1 === '0';
		protocols[index] = null;
		if (f0 === 'm=application' && f2 === 'TCP/DTLS/SCTP') {
			protocols[index] = f2;
			lines[start] =
				sp2 === -1
					? `${mLine.slice(0, sp1 + 1)}UDP/DTLS/SCTP`
					: `${mLine.slice(0, sp1 + 1)}UDP/DTLS/SCTP${mLine.slice(sp2)}`;
		}
		let named = -1;
		let last = start;
		for (let at = start + 1; at < end; at++) {
			if (lines[at].startsWith('a=mid:')) named = at;
			if (lines[at].startsWith('a=')) last = at;
		}
		const mid = named < 0 ? '' : lines[named].slice(6).trim();
		mids[index] = mid || String(index);
		// among the section's attributes: the stack reads none after a c= line
		if (named < 0) lines.splice(last + 1, 0, `a=mid:${mids[index]}`);
		else if (!mid) lines[named] = `a=mid:${mids[index]}`;
	}
	let grouped = false;
	const firstStart = starts[0];
	for (let i = 0; i < firstStart; i++) {
		if (lines[i].startsWith('a=group:BUNDLE')) {
			grouped = true;
			break;
		}
	}
	// a rejected section (port 0) is in no bundle
	if (!grouped) {
		let bundled = '';
		for (let i = 0; i < mids.length; i++) {
			if (!rejected[i]) bundled = bundled ? `${bundled} ${mids[i]}` : mids[i];
		}
		lines.splice(
			firstStart,
			0,
			bundled ? `a=group:BUNDLE ${bundled}` : 'a=group:BUNDLE',
		);
	}
	let joined = lines.length ? lines[0] : '';
	for (let i = 1; i < lines.length; i++) joined += CRLF + lines[i];
	return { sdp: joined, grouped, protocols };
}

/**
 * A remote description for the stack: one whose sections are all stopped
 * has no bundle left and Chrome writes no `a=group` line, which the stack
 * insists on; it reads an empty one.
 */
export function withGroup(sdp: string): string {
	if (/^a=group:/m.test(sdp) || /^m=\S+ (?!0 )/m.test(sdp)) return sdp;
	let at: number;
	if (sdp.charCodeAt(0) === 109 && sdp.charCodeAt(1) === 61) {
		at = 0;
	} else {
		const nl = sdp.indexOf('\nm=');
		at = nl === -1 ? -1 : nl + 1;
	}
	return at === -1
		? sdp
		: `${sdp.slice(0, at)}a=group:BUNDLE${CRLF}${sdp.slice(at)}`;
}

/** the first m-section's index whose mid is `mid` */
export function midIndex(sdp: string, mid: string): number {
	let index = -1;
	const len = sdp.length;
	let start = 0;
	while (start <= len) {
		const nl = sdp.indexOf('\n', start);
		const lineEnd =
			nl === -1
				? len
				: nl > start && sdp.charCodeAt(nl - 1) === 13
					? nl - 1
					: nl;
		const lineLen = lineEnd - start;
		if (
			lineLen >= 2 &&
			sdp.charCodeAt(start) === 109 &&
			sdp.charCodeAt(start + 1) === 61
		)
			index++;
		else if (
			lineLen >= 6 &&
			sdp.charCodeAt(start) === 97 &&
			sdp.startsWith('a=mid:', start)
		) {
			let ms = start + 6;
			let me = lineEnd;
			while (ms < me && sdp.charCodeAt(ms) <= 32) ms++;
			while (me > ms && sdp.charCodeAt(me - 1) <= 32) me--;
			if (me - ms === mid.length && sdp.startsWith(mid, ms)) return index;
		}
		if (nl === -1) break;
		start = nl + 1;
	}
	return -1;
}

/**
 * The names of the m-sections this side creates. A section's name is what
 * its packets carry (the MID header extension), so the stack's name for a
 * section is the one both ends read, and for one this side offers first it
 * is the name Chrome would give: Chrome counts up from "0" and passes over
 * every number a description has used, its own or the peer's, and never
 * goes back (a section whose offer was rolled back gets the next number
 * when it is offered again). Pages lean on the names (a hard-coded
 * `sdpMid: '0'`).
 */
export class MidNames {
	#known = new Set<number>();
	/** the names of the next `count` sections this side creates */
	next(count: number): string[] {
		const names: string[] = [];
		for (let number = 0; names.length < count; number++)
			if (!this.#known.has(number)) names.push(String(number));
		return names;
	}
	/** a description, made here or set: the numbers among its names are used */
	saw(sdp: string) {
		const len = sdp.length;
		let start = 0;
		while (start <= len) {
			const nl = sdp.indexOf('\n', start);
			const lineEnd =
				nl === -1
					? len
					: nl > start && sdp.charCodeAt(nl - 1) === 13
						? nl - 1
						: nl;
			if (sdp.startsWith('a=mid:', start)) {
				const name = sdp.slice(start + 6, lineEnd).trim();
				const nl = name.length;
				if (nl >= 1 && nl <= 9) {
					let val = 0;
					let ok = true;
					for (let i = 0; i < nl; i++) {
						const d = name.charCodeAt(i) - 48;
						if (d < 0 || d > 9) {
							ok = false;
							break;
						}
						val = val * 10 + d;
					}
					if (ok) this.#known.add(val);
				}
			}
			if (nl === -1) break;
			start = nl + 1;
		}
	}
}
