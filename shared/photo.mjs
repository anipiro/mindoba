// Checks on a photo sent with a defect claim, before the agent looks at it.
//
// A photo cannot be proven genuine. These checks catch the cheap ways to fake a claim:
//   reused   the same photo (same bytes, or the same camera shot re-saved) was already sent for another order
//   older    the camera says it was taken before the order was placed
//   edited   the file was saved by an editing app
//   no_camera_data  no camera record at all (a screenshot or a picture from the web), shown as a note only
// The results go to the agent as facts and into the dispute file. They do not refund or refuse anything themselves.
import fs from 'node:fs';
import crypto from 'node:crypto';

const EDITORS = /photoshop|lightroom|gimp|snapseed|picsart|affinity|pixelmator|canva|facetune|paint\.net|photopea|meitu|vsco/i;

/** Reads the few EXIF fields the checks need from a JPEG. Returns null when there are none. */
export function readExif(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 < buffer.length) {
    if (buffer[at] !== 0xff) return null;
    const marker = buffer[at + 1];
    const size = buffer.readUInt16BE(at + 2);
    if (marker === 0xe1 && buffer.toString('latin1', at + 4, at + 10) === 'Exif\0\0') return parseTiff(buffer.subarray(at + 10, at + 2 + size));
    if (marker === 0xda) return null; // image data starts: no EXIF block before it
    at += 2 + size;
  }
  return null;
}

function parseTiff(tiff) {
  if (tiff.length < 8) return null;
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (o) => (little ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o) => (little ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const out = {};
  const names = { 0x010f: 'make', 0x0110: 'model', 0x0131: 'software', 0x0132: 'modified', 0x9003: 'taken', 0x8769: 'exif_ifd' };
  const readIfd = (offset, depth) => {
    if (offset + 2 > tiff.length || depth > 2) return;
    const count = u16(offset);
    for (let i = 0; i < count; i++) {
      const entry = offset + 2 + i * 12;
      if (entry + 12 > tiff.length) return;
      const name = names[u16(entry)];
      if (!name) continue;
      const type = u16(entry + 2);
      const n = u32(entry + 4);
      if (name === 'exif_ifd') {
        readIfd(u32(entry + 8), depth + 1);
      } else if (type === 2) {
        const start = n <= 4 ? entry + 8 : u32(entry + 8);
        if (start + n <= tiff.length) out[name] = tiff.toString('latin1', start, start + n).replace(/\0+$/, '').trim();
      }
    }
  };
  try {
    readIfd(u32(4), 0);
  } catch {
    return Object.keys(out).length ? out : null;
  }
  return Object.keys(out).length ? out : null;
}

/** "2026:12:05 14:03:11" (camera local time) to a Date, or null. */
export function exifDate(value) {
  const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(value || '');
  return m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`) : null;
}

/**
 * A small registry of photos already sent, in one JSON file.
 * @param {string} file
 */
export function createPhotoRegistry(file) {
  let seen = {};
  try {
    seen = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    seen = {};
  }
  const save = () => {
    try {
      fs.writeFileSync(file, JSON.stringify(seen, null, 2));
    } catch {
      // a read-only disk only costs the reuse check its memory across restarts
    }
  };

  /**
   * @param {{media_type: string, data: string}} image  base64 image as the console sends it
   * @param {{orderId: string, orderCreatedAt?: string|null}} order
   */
  function check(image, { orderId, orderCreatedAt = null }) {
    const bytes = Buffer.from(image.data, 'base64');
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    const exif = image.media_type === 'image/jpeg' ? readExif(bytes) : null;
    const shot = exif?.taken && (exif.make || exif.model) ? `${exif.make || ''}|${exif.model || ''}|${exif.taken}` : null;
    const findings = [];

    const before = seen[sha] || (shot && Object.values(seen).find((s) => s.shot === shot));
    if (before && before.order_id !== orderId) findings.push({ code: 'reused', severity: 'high', order_id: before.order_id, at: before.at });

    const taken = exifDate(exif?.taken);
    // Camera clocks have no time zone: allow a day of slack before calling it older than the order.
    if (taken && orderCreatedAt && taken.getTime() < Date.parse(orderCreatedAt) - 24 * 3600_000) {
      findings.push({ code: 'older', severity: 'high', taken: exif.taken, order_created_at: orderCreatedAt });
    }
    if (exif?.software && EDITORS.test(exif.software)) findings.push({ code: 'edited', severity: 'medium', software: exif.software });
    if (!exif?.make && !exif?.model && !exif?.taken) findings.push({ code: 'no_camera_data', severity: 'low' });

    if (!seen[sha]) {
      seen[sha] = { order_id: orderId, at: new Date().toISOString(), ...(shot ? { shot } : {}) };
      save();
    }
    return {
      sha256: sha,
      camera: exif ? { make: exif.make || null, model: exif.model || null, taken: exif.taken || null, software: exif.software || null } : null,
      findings,
      verdict: findings.some((f) => f.severity === 'high') ? 'doubtful' : findings.some((f) => f.severity === 'medium') ? 'check' : 'no_issue_found',
    };
  }

  return { check };
}

/** The checks as plain sentences, for the agent and the dispute file. */
export function describePhotoCheck(result, lang = 'en') {
  const ka = lang === 'ka';
  return result.findings.map((f) => {
    if (f.code === 'reused') return ka ? `ეს ფოტო უკვე გამოიგზავნა სხვა შეკვეთაზე (${f.order_id}).` : `This photo was already sent for another order (${f.order_id}).`;
    if (f.code === 'older') return ka ? `კამერის მიხედვით ფოტო გადაღებულია ${f.taken}-ზე, შეკვეთამდე.` : `The camera says it was taken on ${f.taken}, before the order was placed.`;
    if (f.code === 'edited') return ka ? `ფაილი შენახულია რედაქტორით: ${f.software}.` : `The file was saved by an editing app: ${f.software}.`;
    return ka ? 'ფოტოს კამერის მონაცემები არ აქვს (შესაძლოა სქრინშოტია ან ინტერნეტიდანაა).' : 'The photo has no camera data (it may be a screenshot or from the web).';
  });
}
