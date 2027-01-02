//! Audio and video over the records boundary (docs/webrtc-over-wisp.md,
//! sections 8 and 9). The stack packetizes and depacketizes; the host
//! encodes and decodes (WebCodecs in the worker), so what crosses here is
//! whole encoded frames: one Opus packet, one VP8 frame, one H.264 access
//! unit in Annex B.
//!
//! The host says what it can encode and decode and how it numbers them (the
//! `codecs` and `exts` fields of the configuration, in the words of the SDP
//! lines a browser writes), so the payload types and the extension ids are
//! the browser's and nothing about a browser version is compiled in here.

use str0m::format::{Codec, CodecConfig, FormatParams, PayloadParams};
use str0m::media::{Direction, Frequency, MediaData, MediaKind, Mid};
use str0m::rtp::{Extension, ExtensionMap, FrameParts};

use crate::dd;
use crate::size;

/// A media section, as the host knows it: the index into the connection's
/// list is its name on both sides of the boundary.
pub struct MediaSlot {
	/// None until the offer that carries the section is made (the stack
	/// holds a change only until it is applied, as with channels)
	pub mid: Option<Mid>,
	pub kind: MediaKind,
	/// the direction this side wants, which every offer of ours states
	/// again (a browser offers the transceiver's direction, not the
	/// negotiated one); None for a section the peer added until the host
	/// has said
	pub wanted: Option<Direction>,
	/// the `a=msid` stream and track of what this side sends
	pub stream: Option<String>,
	pub track: Option<String>,
	/// simulcast layers this side sends, by rid
	pub rids: Vec<String>,
	/// the next offer stops the section
	pub stop: bool,
	/// the host has been told the stack has the section
	pub announced: bool,
	/// the dependency descriptors received, for each stream by its rid
	pub described: Vec<(Option<String>, dd::Track)>,
}

// frame flags, both ways
/// the frame is a keyframe (received frames only: the stack reads it off the payload)
pub const FLAG_KEYFRAME: u8 = 1;
/// nothing was lost between this frame and the one before it (received frames only)
pub const FLAG_CONTIGUOUS: u8 = 2;
/// the first frame after a silence
pub const FLAG_TALKSPURT: u8 = 4;
/// the audio level says a voice is speaking
pub const FLAG_VOICE: u8 = 8;
/// a dependency descriptor goes with the frame (`Described`, `Frame::described`)
pub const FLAG_DESCRIBED: u8 = 16;
/// a received picture's next layer follows in another record (received frames only)
pub const FLAG_PART: u8 = 32;

/// "none" for the level and orientation bytes
pub const ABSENT: u8 = 255;

/// what a payload type carries, for the host's choice of decoder
pub fn codec_id(codec: Codec) -> u8 {
	match codec {
		Codec::Opus => 1,
		Codec::PCMU => 2,
		Codec::PCMA => 3,
		Codec::G722 => 4,
		Codec::CN => 5,
		// RFC 4733 events: the host reads them, and plays no sound of them
		Codec::Tele => 6,
		Codec::Vp8 => 10,
		Codec::Vp9 => 11,
		Codec::H264 => 12,
		Codec::Av1 => 13,
		Codec::H265 => 14,
		_ => 0,
	}
}

pub fn kind_name(kind: MediaKind) -> &'static str {
	match kind {
		MediaKind::Audio => "audio",
		MediaKind::Video => "video",
	}
}

pub fn direction(text: &str) -> Option<Direction> {
	match text {
		"sendrecv" => Some(Direction::SendRecv),
		"sendonly" => Some(Direction::SendOnly),
		"recvonly" => Some(Direction::RecvOnly),
		"inactive" => Some(Direction::Inactive),
		_ => None,
	}
}

fn sends(direction: Direction) -> bool {
	matches!(direction, Direction::SendRecv | Direction::SendOnly)
}

fn receives(direction: Direction) -> bool {
	matches!(direction, Direction::SendRecv | Direction::RecvOnly)
}

fn of(send: bool, receive: bool) -> Direction {
	match (send, receive) {
		(true, true) => Direction::SendRecv,
		(true, false) => Direction::SendOnly,
		(false, true) => Direction::RecvOnly,
		(false, false) => Direction::Inactive,
	}
}

/// A media section of an offer this side has a direction for
pub struct Wanted {
	pub mid: String,
	pub kind: MediaKind,
	pub direction: Direction,
}

/// An offer with each media section's direction narrowed to what this side
/// wants of it. The stack answers an offered section with the offer's
/// direction turned around, and a browser answers with what its transceiver
/// wants within that (a section nobody added a track to is answered
/// `recvonly`): so the peer's direction is cut down here, before the stack
/// reads it, to what this side takes of it, and the answer comes out as the
/// browser's would. `want` is asked by section number, 0 for the first `m=`.
pub(crate) fn direction_str(d: Direction) -> &'static str {
	match d {
		Direction::SendRecv => "sendrecv",
		Direction::SendOnly => "sendonly",
		Direction::RecvOnly => "recvonly",
		Direction::Inactive => "inactive",
	}
}

pub fn narrowed(offer: &str, want: impl Fn(usize) -> Option<Direction>) -> (String, Vec<Wanted>) {
	let mut out = String::with_capacity(offer.len() + 32);
	let mut wanted = Vec::new();
	// the section being read: its number, what this side wants, whether a
	// direction line was seen and the line ending in use
	let mut section: Option<(usize, Direction, bool)> = None;
	let mut count = 0;
	let mut ending = "\r\n";
	let close = |out: &mut String, section: &Option<(usize, Direction, bool)>, ending: &str| {
		// a section without a direction line offers `sendrecv`
		if let Some((_, want, false)) = section {
			let narrowed = of(receives(*want), sends(*want));
			if narrowed != Direction::SendRecv {
				out.push_str("a=");
				out.push_str(direction_str(narrowed));
				out.push_str(ending);
			}
		}
	};
	for line in offer.split_inclusive('\n') {
		let bare = line.trim_end_matches(['\r', '\n']);
		if line.ends_with("\r\n") {
			ending = "\r\n";
		} else if line.ends_with('\n') {
			ending = "\n";
		}
		if let Some(rest) = bare.strip_prefix("m=") {
			close(&mut out, &section, ending);
			let kind = if rest.starts_with("audio") {
				Some(MediaKind::Audio)
			} else if rest.starts_with("video") {
				Some(MediaKind::Video)
			} else {
				None
			};
			section = match (kind, want(count)) {
				(Some(kind), Some(direction)) => {
					wanted.push(Wanted {
						mid: String::new(),
						kind,
						direction,
					});
					Some((count, direction, false))
				}
				_ => None,
			};
			count += 1;
			out.push_str(line);
			continue;
		}
		if let Some((_, want, seen)) = section.as_mut() {
			if let Some(mid) = bare.strip_prefix("a=mid:") {
				if let Some(last) = wanted.last_mut() {
					last.mid = mid.to_string();
				}
			} else if let Some(offered) = bare.strip_prefix("a=").and_then(direction) {
				*seen = true;
				// the peer sends what this side receives, and receives
				// what this side sends
				let narrowed = of(
					sends(offered) && receives(*want),
					receives(offered) && sends(*want),
				);
				out.push_str("a=");
				out.push_str(direction_str(narrowed));
				out.push_str(&line[bare.len()..]);
				continue;
			}
		}
		out.push_str(line);
	}
	if !out.ends_with('\n') && section.is_some() {
		out.push_str(ending);
	}
	close(&mut out, &section, ending);
	(out, wanted)
}

/// One `pt,name,clock,channels,fmtp` entry of a codec list
struct Entry<'a> {
	pt: u8,
	name: &'a str,
	clock: u32,
	channels: Option<u8>,
	fmtp: &'a str,
}

fn bad_codec_err(entry: &str) -> String {
	let mut msg = String::with_capacity(10 + entry.len());
	msg.push_str("bad codec ");
	msg.push_str(entry);
	msg
}

fn bad_extension_err(entry: &str) -> String {
	let mut msg = String::with_capacity(14 + entry.len());
	msg.push_str("bad extension ");
	msg.push_str(entry);
	msg
}

fn bad_clock_err(pt: u8) -> String {
	let mut msg = String::with_capacity(17);
	msg.push_str("bad clock for ");
	let mut buf = [0u8; 3];
	let mut i = buf.len();
	let mut v = pt;
	if v == 0 {
		i -= 1;
		buf[i] = b'0';
	} else {
		while v > 0 {
			i -= 1;
			buf[i] = b'0' + (v % 10);
			v /= 10;
		}
	}
	msg.push_str(std::str::from_utf8(&buf[i..]).unwrap());
	msg
}

fn entries(list: &str) -> Result<Vec<Entry<'_>>, String> {
	let mut out = Vec::new();
	for entry in list.split('|').filter(|e| !e.is_empty()) {
		let mut parts = entry.splitn(5, ',');
		let mut next = || parts.next().unwrap_or("");
		let pt = next().parse::<u8>().map_err(|_| bad_codec_err(entry))?;
		let name = next();
		let clock = next().parse::<u32>().map_err(|_| bad_codec_err(entry))?;
		let channels = next().parse::<u8>().ok();
		let fmtp = next();
		if pt > 127 || name.is_empty() {
			return Err(bad_codec_err(entry));
		}
		out.push(Entry {
			pt,
			name,
			clock,
			channels,
			fmtp,
		});
	}
	Ok(out)
}

/// The payload type a `rtx` entry repeats (`apt=96`)
fn repeats(entry: &Entry) -> Option<u8> {
	entry
		.fmtp
		.split(';')
		.find_map(|part| part.trim().strip_prefix("apt="))
		.and_then(|pt| pt.parse().ok())
}

/// The codecs of a connection from the host's list: entries
/// `pt,name,clock,channels,fmtp` separated by `|`, which are a browser's
/// `a=rtpmap` and `a=fmtp` lines in its order of preference. `rtx` entries
/// name the payload they repeat (`apt=`). A `red` entry for Opus is taken
/// where the stack can number it (63 over 111, which is the browser's
/// numbering); payloads the stack has no format for (`ulpfec`, video `red`,
/// `flexfec-03`) are left out, so they are never negotiated.
pub fn codecs(config: &mut CodecConfig, list: &str) -> Result<(), String> {
	let entries = entries(list)?;
	config.clear();
	for entry in &entries {
		let codec = Codec::from(entry.name);
		let pt = entry.pt;
		let rtx = entries
			.iter()
			.find(|e| Codec::from(e.name) == Codec::Rtx && repeats(e) == Some(pt))
			.map(|e| e.pt);
		match codec {
			Codec::Rtx | Codec::Red | Codec::Unknown | Codec::Null => continue,
			Codec::Opus if pt == 111 => {
				// "111/111": both blocks of a redundant packet are Opus
				let red = entries.iter().any(|e| {
					Codec::from(e.name) == Codec::Red
						&& e.pt == 63 && e.clock == entry.clock
						&& e.fmtp.split('/').all(|p| p.trim() == "111")
				});
				// the stack's own entry is the browser's: 48 kHz, two
				// channels, `minptime=10;useinbandfec=1`
				config.enable_opus(true, red);
			}
			// the static payload types, which the stack numbers itself
			Codec::PCMU if pt == 0 => config.enable_pcmu(true, false),
			Codec::PCMA if pt == 8 => config.enable_pcma(true, false),
			Codec::G722 if pt == 9 => config.enable_g722(true, false),
			Codec::CN if pt == 13 && entry.clock == 8000 => config.enable_comfort_noise(true),
			_ => {
				// G.722 is 16 kHz audio whose RTP clock says 8000
				let clock = if codec == Codec::G722 { 16000 } else { entry.clock };
				let clock = Frequency::new(clock).ok_or_else(|| bad_clock_err(pt))?;
				let channels = if codec.is_video() || codec.is_tele() {
					None
				} else {
					entry.channels.or(Some(1))
				};
				config.add_config(
					pt.into(),
					rtx.map(Into::into),
					codec,
					clock,
					channels,
					FormatParams::parse_line(entry.fmtp),
				);
			}
		}
	}
	Ok(())
}

pub(crate) fn push_u32(out: &mut String, mut n: u32) {
	if n == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 10];
	let mut pos = 10usize;
	while n > 0 {
		pos -= 1;
		buf[pos] = b'0' + (n % 10) as u8;
		n /= 10;
	}
	// SAFETY: buf[pos..10] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..10]) });
}

/// A negotiated payload in the words of the codec list, with its `rtx` and
/// `red` entries after it
pub(crate) fn codec_name(codec: Codec) -> &'static str {
	match codec {
		Codec::Opus => "opus",
		Codec::PCMU => "PCMU",
		Codec::PCMA => "PCMA",
		Codec::G722 => "G722",
		Codec::CN => "CN",
		Codec::Tele => "telephone-event",
		Codec::Vp8 => "VP8",
		Codec::Vp9 => "VP9",
		Codec::H264 => "H264",
		Codec::Av1 => "AV1",
		Codec::H265 => "H265",
		_ => "unknown",
	}
}

pub fn payload_entry(params: &PayloadParams, out: &mut String) {
	let spec = params.spec();
	let mut push = |pt: u8, name: &str, clock: u32, channels: Option<u8>, fmtp: &str| {
		if !out.is_empty() {
			out.push('|');
		}
		push_u32(out, pt as u32);
		out.push(',');
		out.push_str(name);
		out.push(',');
		push_u32(out, clock);
		out.push(',');
		if let Some(channels) = channels {
			push_u32(out, channels as u32);
		}
		out.push(',');
		out.push_str(fmtp);
	};
	let pt = *params.pt();
	// the clock the host counts frames in: G.722's is 16000 here though
	// its RTP clock says 8000
	let clock = spec.clock_rate.get();
	push(
		pt,
		codec_name(spec.codec),
		clock,
		spec.channels,
		&spec.format.to_string(),
	);
	if let Some(rtx) = params.resend() {
		let mut buf = [0u8; 7];
		let n = fmt_apt(&mut buf, pt);
		push(*rtx, "rtx", clock, None, std::str::from_utf8(&buf[..n]).unwrap());
	}
	if let Some(red) = params.red() {
		let mut buf = [0u8; 7];
		let n = fmt_pair(&mut buf, pt);
		push(*red, "red", clock, spec.channels, std::str::from_utf8(&buf[..n]).unwrap());
	}
}

#[inline]
fn fmt_u8(buf: &mut [u8], mut v: u8) -> usize {
	if v >= 100 {
		buf[0] = b'0' + v / 100;
		v %= 100;
		buf[1] = b'0' + v / 10;
		buf[2] = b'0' + v % 10;
		3
	} else if v >= 10 {
		buf[0] = b'0' + v / 10;
		buf[1] = b'0' + v % 10;
		2
	} else {
		buf[0] = b'0' + v;
		1
	}
}

#[inline]
fn fmt_apt(buf: &mut [u8; 7], pt: u8) -> usize {
	buf[..4].copy_from_slice(b"apt=");
	4 + fmt_u8(&mut buf[4..], pt)
}

#[inline]
fn fmt_pair(buf: &mut [u8; 7], pt: u8) -> usize {
	let n = fmt_u8(&mut buf[..3], pt);
	buf[n] = b'/';
	let m = fmt_u8(&mut buf[n + 1..], pt);
	n + 1 + m
}

/// The header extensions of a connection from the host's list: entries
/// `id:uri` separated by `|`, a browser's `a=extmap` lines. Extensions the
/// stack does not know are left out, so they are never negotiated.
pub fn extensions(list: &str) -> Result<ExtensionMap, String> {
	let known = [
		Extension::AudioLevel,
		Extension::AbsoluteSendTime,
		Extension::AbsoluteCaptureTime,
		Extension::TransmissionTimeOffset,
		Extension::VideoOrientation,
		Extension::TransportSequenceNumber,
		Extension::PlayoutDelay,
		Extension::VideoContentType,
		Extension::VideoTiming,
		Extension::RtpStreamId,
		Extension::RepairedRtpStreamId,
		Extension::RtpMid,
		Extension::ColorSpace,
	];
	let mut map = ExtensionMap::empty();
	for entry in list.split('|').filter(|e| !e.is_empty()) {
		let (id, uri) = entry.split_once(':').ok_or_else(|| bad_extension_err(entry))?;
		let id: u8 = id.parse().map_err(|_| bad_extension_err(entry))?;
		if let Some(extension) = known.iter().find(|e| e.as_uri() == uri) {
			map.set(id, extension.clone());
		} else if uri == dd::URI {
			map.set(id, Extension::with_serializer(uri, dd::Serializer));
		} else if uri == dd::LAYERS_URI {
			map.set(id, Extension::with_serializer(uri, str0m::rtp::vla::Serializer));
		}
	}
	Ok(map)
}

/// A frame the host sends:
/// `[media u8][pt u8][flags u8][level u8][orientation u8][colour 4][age ms u16][time u64][rid len u8][rid][described][bytes]`,
/// `described` (with `FLAG_DESCRIBED`) a picture's dependency descriptor:
/// `[temporal layers u8][temporal u8][number u16][chain u8][fdiff count u8][fdiffs u8...][width u16][height u16]`
pub struct Frame<'a> {
	pub media: usize,
	pub pt: u8,
	pub flags: u8,
	/// the audio level in -dBov (0 loudest, 127 silence), or `ABSENT`
	pub level: u8,
	/// the rotation, as `urn:3gpp:video-orientation` numbers it, or `ABSENT`
	pub orientation: u8,
	/// a picture's color space as the color-space extension states it
	/// (primaries, transfer, matrix, range and chroma siting), all zero for
	/// none
	pub colour: [u8; 4],
	/// how long ago the frame was captured, for the wallclock the sender
	/// reports give its RTP time
	pub age: u16,
	/// the frame's time in units of its payload's clock
	pub time: u64,
	pub rid: Option<&'a str>,
	pub described: Option<Described>,
	pub data: &'a [u8],
}

/// What the host says of a picture it sends, for its dependency descriptor
pub struct Described {
	pub layers: u8,
	pub temporal: u8,
	pub number: u16,
	pub chain: u8,
	pub fdiffs: Vec<u16>,
	pub size: (u16, u16),
}

fn u16_at(bytes: &[u8], at: usize) -> Option<u16> {
	Some(u16::from_be_bytes(bytes.get(at..at + 2)?.try_into().ok()?))
}

pub fn parse_frame(bytes: &[u8]) -> Option<Frame<'_>> {
	let head = bytes.get(..20)?;
	let rid_len = head[19] as usize;
	let rid = bytes.get(20..20 + rid_len)?;
	let mut at = 20 + rid_len;
	let mut described = None;
	if head[2] & FLAG_DESCRIBED != 0 {
		let d = bytes.get(at..at + 6)?;
		let count = d[5] as usize;
		let fdiffs = bytes.get(at + 6..at + 6 + count)?.iter().filter(|&&f| f > 0).map(|&f| f as u16).collect();
		at += 6 + count;
		described = Some(Described {
			layers: d[0],
			temporal: d[1],
			number: u16::from_be_bytes([d[2], d[3]]),
			chain: d[4],
			fdiffs,
			size: (u16_at(bytes, at)?, u16_at(bytes, at + 2)?),
		});
		at += 4;
	}
	Some(Frame {
		media: head[0] as usize,
		pt: head[1],
		flags: head[2],
		level: head[3],
		orientation: head[4],
		colour: head[5..9].try_into().ok()?,
		age: u16::from_be_bytes([head[9], head[10]]),
		time: u64::from_be_bytes(head[11..19].try_into().ok()?),
		rid: if rid_len == 0 {
			None
		} else {
			Some(std::str::from_utf8(rid).ok()?)
		},
		described,
		data: &bytes[at..],
	})
}

/// A frame the stack received, after the tag:
/// `[media u8][pt u8][codec u8][flags u8][level u8][orientation u8][colour 4][time u64][seq u16][rid len u8][rid][width u16][height u16][described][bytes]`,
/// `seq` the RTP sequence number of its first packet, the size the one
/// Chrome reads for a receiver's transform (its dependency descriptor's,
/// else a keyframe's own, 0 by 0 for none), `described` (with
/// `FLAG_DESCRIBED`) what its dependency descriptor says:
/// `[id u32][spatial u8][temporal u8][dependency count u8][dependencies u32...]`.
/// A picture of more than one layer, each with its
/// own descriptor, is a record for each layer, all but the last with
/// `FLAG_PART`. None for a payload of no codec the host knows.
pub fn data_records(tag: u8, media: u8, data: &MediaData, track: &mut dd::Track) -> Vec<Vec<u8>> {
	let codec = codec_id(data.params.spec().codec);
	if codec == 0 {
		return Vec::new();
	}
	let mut flags = 0;
	if data.is_keyframe() {
		flags |= FLAG_KEYFRAME;
	}
	if data.contiguous {
		flags |= FLAG_CONTIGUOUS;
	}
	if data.audio_start_of_talk_spurt {
		flags |= FLAG_TALKSPURT;
	}
	if data.ext_vals.voice_activity == Some(true) {
		flags |= FLAG_VOICE;
	}
	let level = match data.ext_vals.audio_level {
		Some(level) => level.unsigned_abs().min(127),
		None => ABSENT,
	};
	let orientation = match data.ext_vals.video_orientation {
		Some(orientation) => orientation as u8,
		None => ABSENT,
	};
	let rid = data.rid.as_ref().map(|rid| rid.as_bytes()).unwrap_or(&[]);
	// the picture's layers, each with its descriptor: one part without them
	let parts = data.ext_vals.user_values.get::<FrameParts>();
	let count = parts.map_or(1, |p| p.0.len().max(1));
	let mut records = Vec::with_capacity(count);
	let mut from = 0;
	for index in 0..count {
		let part = parts.and_then(|p| p.0.get(index));
		let last = index + 1 == count;
		let end = if last { data.data.len() } else { part.map_or(data.data.len(), |p| p.end.min(data.data.len())) };
		let bytes = &data.data[from.min(end)..end];
		from = end;
		let mut flags = if index == 0 { flags } else { (flags & !FLAG_KEYFRAME) | FLAG_CONTIGUOUS };
		if !last {
			flags |= FLAG_PART;
		}
		let described = part
			.and_then(|p| p.values.get::<dd::Received>())
			.and_then(|received| dd::read(&received.0, &mut track.structure));
		if described.is_some() {
			flags |= FLAG_DESCRIBED;
		}
		// the size Chrome reads: the descriptor's (none of H.264's), else a
		// keyframe's own
		let key = flags & FLAG_KEYFRAME != 0;
		let (width, height) = described
			.as_ref()
			.filter(|_| codec != 12)
			.and_then(|d| d.size)
			.filter(|size| size.0 != 0)
			.or_else(|| if key { size::picture_size(codec, bytes) } else { None })
			.unwrap_or((0, 0));
		let seq = part.map_or(**data.seq_range.start(), |p| p.seq) as u16;
		let mut out = Vec::with_capacity(40 + rid.len() + bytes.len());
		out.push(tag);
		out.push(media);
		out.push(*data.pt);
		out.push(codec);
		out.push(flags);
		out.push(level);
		out.push(orientation);
		out.extend_from_slice(&data.ext_vals.color_space.unwrap_or([0; 4]));
		out.extend_from_slice(&data.time.numer().to_be_bytes());
		out.extend_from_slice(&seq.to_be_bytes());
		out.push(rid.len() as u8);
		out.extend_from_slice(rid);
		out.extend_from_slice(&width.to_be_bytes());
		out.extend_from_slice(&height.to_be_bytes());
		if let Some(d) = described {
			let id = track.id(d.number);
			out.extend_from_slice(&(id as u32).to_be_bytes());
			out.push(d.spatial);
			out.push(d.temporal);
			out.push(d.fdiffs.len() as u8);
			for fdiff in d.fdiffs {
				out.extend_from_slice(&((id - fdiff as i64) as u32).to_be_bytes());
			}
		}
		out.extend_from_slice(bytes);
		records.push(out);
	}
	records
}
