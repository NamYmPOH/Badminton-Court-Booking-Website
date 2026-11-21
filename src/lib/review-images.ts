import { createHash } from "node:crypto";
import sharp from "sharp";
import { PaymentError } from "./payment-error";

export type ReviewPhotoInput = { data: Buffer; mimeType: string };
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;
const MAX_PHOTO_PIXELS = 40_000_000; // Chặn ảnh nén nhỏ nhưng cần quá nhiều bộ nhớ khi giải mã.
const MAX_PHOTO_EDGE = 1600;

export async function validateReviewPhotos(photos: ReviewPhotoInput[]) {
  if (photos.length > 3) throw new PaymentError(400, "Tối đa 3 ảnh cho mỗi đánh giá.");
  if (photos.reduce((sum, p) => sum + p.data.length, 0) > MAX_TOTAL_BYTES) throw new PaymentError(400, "Tổng dung lượng ảnh tối đa 3 MB.");
  for (const photo of photos) {
    const bytes = photo.data;
    if (!bytes.length || bytes.length > MAX_PHOTO_BYTES) throw new PaymentError(400, "Mỗi ảnh phải có dung lượng từ 1 byte đến 2 MB.");
    const jpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
    const png = bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && bytes.subarray(12,16).toString() === "IHDR";
    const webp = bytes.length >= 16 && bytes.subarray(0,4).toString() === "RIFF" && bytes.subarray(8,12).toString() === "WEBP" && bytes.readUInt32LE(4) + 8 === bytes.length;
    if (!(photo.mimeType === "image/jpeg" && jpeg || photo.mimeType === "image/png" && png || photo.mimeType === "image/webp" && webp)) throw new PaymentError(400, "Chỉ nhận ảnh JPEG, PNG hoặc WebP hợp lệ. Không hỗ trợ SVG, GIF, HEIC.");
  }

  const result: (ReviewPhotoInput & { sha256: string })[] = [];
  let totalBytes = 0;
  // Giải mã lần lượt, không giữ đồng thời nhiều ảnh 40 megapixel trong bộ nhớ.
  for (const photo of photos) {
    let data: Buffer;
    try {
      data = await sharp(photo.data, { limitInputPixels: MAX_PHOTO_PIXELS, failOn: "error" })
        .rotate() // Áp dụng EXIF orientation trước khi bỏ metadata.
        .resize({ width: MAX_PHOTO_EDGE, height: MAX_PHOTO_EDGE, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 82, effort: 4 })
        .toBuffer(); // Sharp mặc định không sao chép EXIF/GPS, ICC hoặc XMP.
    } catch {
      throw new PaymentError(400, "Ảnh bị hỏng hoặc vượt quá giới hạn 40 megapixel.");
    }
    // Kiểm tra cả đầu ra: re-encode không bảo đảm ảnh luôn nhỏ hơn bản gốc.
    if (!data.length || data.length > MAX_PHOTO_BYTES) throw new PaymentError(400, "Ảnh sau xử lý vượt quá giới hạn 2 MB.");
    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_BYTES) throw new PaymentError(400, "Tổng dung lượng ảnh sau xử lý vượt quá giới hạn 3 MB.");
    result.push({ data, mimeType: "image/webp", sha256: createHash("sha256").update(data).digest("hex") });
  }
  return result;
}
