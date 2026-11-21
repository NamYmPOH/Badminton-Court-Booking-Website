const fs = require('node:fs');
const ts = require('typescript');
const sharp = require('sharp');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText, filename);
const { validateReviewPhotos } = require('../src/lib/review-images.ts');
const { PaymentError } = require('../src/lib/payment-error.ts');
const MiB = 1024 * 1024;
const hash = data => createHash('sha256').update(data).digest('hex');
const rejected = input => assert.rejects(validateReviewPhotos(input), error => error.status === 400);
async function photo(format = 'jpeg', color = '#cc2222', width = 40, height = 20) {
  const data = await sharp({ create: { width, height, channels: 3, background: color } }).toFormat(format).toBuffer();
  return { data, mimeType: `image/${format}` };
}
// JPEG COM segments are valid padding; boundary fixtures still pass full decoding.
function padJpeg(input, size) {
  const segments = [];
  let remaining = size - input.data.length;
  while (remaining > 0) {
    let chunkSize = Math.min(remaining, 65537);
    if (remaining > chunkSize && remaining - chunkSize < 4) chunkSize -= 4;
    assert.ok(chunkSize >= 4);
    const segment = Buffer.alloc(chunkSize);
    segment.set([0xff, 0xfe]);
    segment.writeUInt16BE(chunkSize - 2, 2);
    segments.push(segment);
    remaining -= chunkSize;
  }
  return { ...input, data: Buffer.concat([input.data.subarray(0, 2), ...segments, input.data.subarray(2)]) };
}
function hasGpsIfd(exif) {
  const start = exif.subarray(0, 6).equals(Buffer.from('Exif\0\0')) ? 6 : 0;
  const little = exif.toString('ascii', start, start + 2) === 'II';
  const read16 = offset => little ? exif.readUInt16LE(offset) : exif.readUInt16BE(offset);
  const read32 = offset => little ? exif.readUInt32LE(offset) : exif.readUInt32BE(offset);
  const ifd0 = start + read32(start + 4);
  for (let index = 0; index < read16(ifd0); index++) {
    const entry = ifd0 + 2 + index * 12;
    if (read16(entry) === 0x8825) {
      const gps = start + read32(entry + 8);
      const tags = Array.from({ length: read16(gps) }, (_, i) => read16(gps + 2 + i * 12));
      return tags.includes(2) && tags.includes(4);
    }
  }
  return false;
}
test('Review photos: giải mã JPEG/PNG/WebP thật, xuất WebP và hash bytes mới', async () => {
  assert.deepEqual(await validateReviewPhotos([]), []);
  const input = await Promise.all(['jpeg', 'png', 'webp'].map(format => photo(format)));
  const snapshots = input.map(p => Buffer.from(p.data));
  const result = await validateReviewPhotos(input);
  assert.equal(result.length, 3);
  for (let i = 0; i < result.length; i++) {
    assert.equal(result[i].mimeType, 'image/webp');
    assert.equal(result[i].sha256, hash(result[i].data));
    const metadata = await sharp(result[i].data).metadata();
    assert.equal(metadata.format, 'webp');
    assert.equal(metadata.width, 40, 'không phóng lớn ảnh nhỏ');
    assert.equal(metadata.height, 20);
    assert.deepEqual(input[i].data, snapshots[i], 'không sửa bytes caller');
    assert.equal(Object.hasOwn(input[i], 'sha256'), false);
  }
  assert.notDeepEqual(result[0].data, input[0].data);
  assert.notEqual(result[0].sha256, hash(input[0].data));
});
test('Review photos: loại GPS/EXIF/ICC/XMP và xoay trước khi giới hạn cạnh 1600px', async () => {
  const data = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#2255cc' } })
    .withMetadata({ orientation: 6 })
    .withExifMerge({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '21/1 1/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '105/1 50/1 0/1' } })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" dc:title="private-review-location"/></rdf:RDF></x:xmpmeta>')
    .jpeg().toBuffer();
  const original = await sharp(data).metadata();
  assert.equal(original.orientation, 6);
  assert.ok(hasGpsIfd(original.exif), 'fixture JPEG thật phải chứa tọa độ GPS');
  assert.ok(original.icc);
  assert.ok(original.xmp);
  const [processed] = await validateReviewPhotos([{ data, mimeType: 'image/jpeg' }]);
  const metadata = await sharp(processed.data).metadata();
  assert.equal(metadata.width, 800);
  assert.equal(metadata.height, 1600);
  for (const key of ['exif', 'orientation', 'icc', 'xmp', 'iptc']) assert.equal(metadata[key], undefined, key);
  assert.equal(processed.data.includes(Buffer.from('private-review-location')), false);
  assert.equal(processed.sha256, hash(processed.data));
  assert.equal(processed.mimeType, 'image/webp');
});
test('Review photos: cùng upload có hash ổn định cho retry, ảnh khác có hash khác', async () => {
  const first = await photo();
  const changed = await photo('jpeg', '#22cc22');
  const [a, b, c] = await validateReviewPhotos([first, { ...first, data: Buffer.from(first.data) }, changed]);
  assert.equal(a.sha256, b.sha256);
  assert.deepEqual(a.data, b.data);
  assert.notEqual(a.sha256, c.sha256);
});
test('Review photos: từ chối quá ba file hoặc ảnh rỗng', async () => {
  const input = await photo();
  await rejected([input, input, input, input]);
  await rejected([{ data: Buffer.alloc(0), mimeType: 'image/jpeg' }]);
});
test('Review photos: chấp nhận đúng 2MiB mỗi ảnh và 3MiB tổng với JPEG đầy đủ', async () => {
  const input = await photo();
  const result = await validateReviewPhotos([padJpeg(input, 2 * MiB), padJpeg(input, MiB)]);
  assert.equal(result.length, 2);
  assert.ok(result.every(p => p.data.length <= 2 * MiB));
});
test('Review photos: từ chối vượt hạn mức đầu vào của từng file và tổng', async () => {
  const input = await photo();
  await rejected([padJpeg(input, 2 * MiB + 1)]);
  await rejected([padJpeg(input, 2 * MiB), padJpeg(input, MiB + 1)]);
  await rejected([padJpeg(input, MiB + 1), padJpeg(input, MiB), padJpeg(input, MiB)]);
});
test('Review photos: MIME phải khớp bytes, không chấp nhận SVG/GIF/HEIC', async () => {
  const jpeg = await photo();
  const png = await photo('png');
  const webp = await photo('webp');
  await rejected([{ ...jpeg, mimeType: 'image/png' }]);
  await rejected([{ ...png, mimeType: 'image/jpeg' }]);
  await rejected([{ ...webp, mimeType: 'image/png' }]);
  for (const mimeType of ['image/svg+xml', 'image/gif', 'image/heic', 'text/html', 'application/octet-stream']) await rejected([{ ...jpeg, mimeType }]);
  await rejected([{ data: Buffer.from('<svg onload="alert(1)"></svg>'), mimeType: 'image/png' }]);
  await rejected([{ data: Buffer.from('GIF89a-not-a-png'), mimeType: 'image/png' }]);
});
test('Review photos: từ chối signature hỏng và file giả đủ magic bytes nhưng không decode được', async () => {
  const jpeg = await photo();
  const broken = { ...jpeg, data: Buffer.from(jpeg.data) };
  broken.data[broken.data.length - 1] = 0;
  await rejected([broken]);
  await rejected([{ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]), mimeType: 'image/jpeg' }]);
  const png = await photo('png');
  await rejected([{ ...png, data: png.data.subarray(0, 16) }]);
  const corruptPng = { ...png, data: Buffer.from(png.data) };
  corruptPng.data.write('IDAT', 12);
  await rejected([corruptPng]);
  const webp = await photo('webp');
  const wrongWebpSize = { ...webp, data: Buffer.from(webp.data) };
  wrongWebpSize.data.writeUInt32LE(200, 4);
  await rejected([wrongWebpSize]);
});
test('Review photos: ảnh nén nhỏ vượt 40 megapixel bị chặn trước giải mã đầy đủ', async () => {
  const input = await photo('png', '#ffffff', 8000, 5001);
  assert.ok(input.data.length < 2 * MiB);
  await assert.rejects(validateReviewPhotos([input]), error => error.status === 400 && /40 megapixel/.test(error.message));
});
// Stub chỉ encoder output để kiểm tra giới hạn lưu DB khi re-encode làm tăng bytes.
// Các test bên trên dùng decoder/encoder Sharp thật.
function withEncodedSizes(sizes) {
  let index = 0;
  const encoder = () => {
    const pipeline = { rotate: () => pipeline, resize: () => pipeline, webp: () => pipeline, toBuffer: async () => Buffer.alloc(sizes[index++]) };
    return pipeline;
  };
  const source = ts.transpileModule(fs.readFileSync(require.resolve('../src/lib/review-images.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  const compiled = { exports: {} };
  new Function('require', 'exports', 'module', source)(
    name => name === 'sharp' ? encoder : name === './payment-error' ? { PaymentError } : require(name),
    compiled.exports, compiled,
  );
  return compiled.exports.validateReviewPhotos;
}
test('Review photos: kiểm tra giới hạn 2MiB/ảnh và 3MiB tổng trên bytes sau encode', async () => {
  const input = await photo();
  await assert.rejects(withEncodedSizes([2 * MiB + 1])([input]), error => error.status === 400 && /sau xử lý/.test(error.message));
  await assert.rejects(withEncodedSizes([2 * MiB, MiB + 1])([input, input]), error => error.status === 400 && /sau xử lý/.test(error.message));
  assert.equal((await withEncodedSizes([2 * MiB, MiB])([input, input])).length, 2);
});
