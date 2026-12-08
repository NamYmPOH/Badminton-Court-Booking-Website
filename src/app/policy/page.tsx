import type { Metadata } from "next";
import Link from "next/link";
import { BRAND } from "@/lib/config/brand";
import { Clock, RefreshCcw, ShieldCheck, AlertCircle, HelpCircle, CheckCircle } from "lucide-react";

export const metadata: Metadata = {
  title: `Chính sách đặt, hủy & hoàn tiền — ${BRAND.name}`,
  description: `Quy định chi tiết về thời gian giữ chỗ, quy trình thanh toán QR, điều kiện hủy lịch và quy trình hoàn tiền trên ${BRAND.name}.`,
};

export default function PolicyPage() {
  return (
    <div className="mx-auto max-w-4xl px-4 py-10 sm:px-6 sm:py-16">
      {/* Header */}
      <div className="space-y-3 border-b border-border pb-8">
        <div className="inline-flex items-center gap-2 rounded-full bg-court-50 border border-court-200 px-3 py-1 text-xs font-semibold text-court-700">
          <RefreshCcw className="h-3.5 w-3.5 text-court-600" />
          <span>Quy định & Chính sách</span>
        </div>
        <h1 className="text-3xl font-extrabold tracking-tight text-ink sm:text-4xl">
          Chính sách Đặt sân, Hủy lịch & Hoàn tiền
        </h1>
        <p className="text-xs text-muted">
          Phiên bản có hiệu lực từ ngày: <strong>31/10/2026</strong>
        </p>
      </div>

      <div className="mt-8 space-y-10 text-sm leading-relaxed text-ink/90">
        {/* Phần 1: Giữ chỗ & Thanh toán */}
        <section className="space-y-4">
          <h2 className="text-lg font-bold text-ink flex items-center gap-2">
            <Clock className="h-5 w-5 text-court-600" />
            1. Quy tắc Giữ chỗ tạm thời (TTL) & Thanh toán
          </h2>
          <div className="rounded-xl border border-border bg-surface p-5 space-y-3">
            <p className="text-xs text-muted leading-relaxed">
              Nhằm đảm bảo tính công bằng và tránh việc chiếm dụng khung giờ ảo, hệ thống áp dụng cơ chế khóa giờ tạm thời:
            </p>
            <ul className="list-disc list-inside space-y-1.5 text-xs text-muted leading-relaxed">
              <li>
                <strong>Thời hạn giữ chỗ (TTL):</strong> Đơn thanh toán thông thường được giữ tối đa <strong>5 phút</strong>. Nếu chọn chia tiền nhóm, thời hạn được kéo dài tối đa <strong>30 phút từ lúc tạo nhóm</strong> để các thành viên tham gia và thanh toán; mọi thời hạn đều kết thúc trước giờ bắt đầu chơi.
              </li>
              <li>
                <strong>Xử lý khi hết hạn:</strong> Nếu quá thời gian giữ chỗ mà giao dịch chuyển khoản chưa hoàn tất, đơn sẽ tự động chuyển sang trạng thái hết hạn và các khung giờ sẽ được giải phóng ngay lập tức cho người chơi khác đặt.
              </li>
              <li>
                <strong>Khớp lệnh tự động:</strong> Khi chuyển khoản đúng cú pháp qua mã VietQR (SePay), đơn đặt sẽ được chuyển sang trạng thái <strong>Đã xác nhận (CONFIRMED)</strong> trong vòng vài giây mà không cần nhân viên duyệt thủ công.
              </li>
            </ul>
          </div>
        </section>

        {/* Phần 2: Điều kiện Hủy lịch & Bảng tỷ lệ hoàn */}
        <section className="space-y-4">
          <h2 className="text-lg font-bold text-ink flex items-center gap-2">
            <AlertCircle className="h-5 w-5 text-court-600" />
            2. Quy định Tự hủy Online, Tỷ lệ Hoàn tiền & Hủy HLV
          </h2>
          <div className="space-y-3 text-xs text-muted leading-relaxed">
            <p>
              Hệ thống tách biệt rõ <strong>thời hạn được phép tự hủy online</strong> (do từng cơ sở cấu hình) và <strong>tỷ lệ hoàn tiền</strong> tính theo thời điểm yêu cầu hợp lệ trên máy chủ:
            </p>
            <div className="grid gap-4 sm:grid-cols-2 pt-1">
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-4 space-y-1.5">
                <h3 className="font-bold text-emerald-900 text-xs flex items-center gap-1.5">
                  <CheckCircle className="h-4 w-4 text-emerald-600" />
                  Đơn cá nhân & Đơn nhóm mới (2026-v2)
                </h3>
                <p className="text-emerald-800 leading-normal">
                  • Từ <strong>24 giờ trở lên</strong> trước giờ chơi đầu tiên: Hoàn <strong>100%</strong>.<br />
                  • Từ <strong>4 giờ</strong> (Thành viên đã xác thực email khi đặt đơn) hoặc <strong>6 giờ</strong> (Vãng lai / chưa xác thực email) đến dưới 24 giờ: Hoàn <strong>50%</strong>.<br />
                  • Dưới ngưỡng trên hoặc đã đến giờ chơi: Hoàn <strong>0%</strong>. Khi hủy cả đơn, phí HLV còn trong đơn được hoàn cùng tỷ lệ với sân, tính theo giờ chơi đầu tiên. Đơn chưa thanh toán có thể hủy trước giờ chơi không cần qua hạn cơ sở.
                </p>
              </div>

              <div className="rounded-xl border border-rose-200 bg-rose-50/60 p-4 space-y-1.5">
                <h3 className="font-bold text-rose-900 text-xs flex items-center gap-1.5">
                  <AlertCircle className="h-4 w-4 text-rose-600" />
                  Hạn tự hủy của cơ sở & Chính sách cũ
                </h3>
                <p className="text-rose-800 leading-normal">
                  • Với đơn đã xác nhận hoặc đã thu tiền, bạn chỉ tự hủy online trước hạn <strong>cancelBeforeHours</strong> của sân. Sau hạn đó, vui lòng liên hệ trực tiếp sân.<br />
                  • Đơn nhóm thuộc phiên bản chính sách cũ giữ nguyên cam kết cũ (&gt;24h: 100%, 12–24h: 50%, &lt;12h: 0%). Nhóm chưa xác nhận nhưng đã thu một phần, trưởng nhóm chủ động hủy hoặc hết hạn giữ chỗ được hoàn 100% phần tiền thực thu hợp lệ cho đúng người đã trả.
                </p>
              </div>
            </div>

            <div className="rounded-xl border border-border bg-surface p-4 text-xs text-muted space-y-1">
              <div className="font-bold text-ink">Quy định hủy riêng Huấn luyện viên (giữ nguyên sân):</div>
              <p>
                • Với đơn <strong>đã xác nhận và thanh toán đủ</strong>, khách có thể tự hủy riêng HLV theo mốc <strong>24/6 giờ</strong> (≥24h: 100%, 6–dưới 24h: 50%, dưới 6h: 0% nhưng vẫn giải phóng lịch HLV). Phần phí hủy HLV giữ lại được tách riêng, không tính hoàn lại nếu sau đó hủy tiếp sân.
              </p>
              <p>
                • Nếu <strong>HLV chủ động hủy</strong> trước giờ dạy, hệ thống bỏ 100% phí HLV khỏi đơn, phần tiền vượt tổng mới chuyển chờ hoàn theo chứng từ thu và lịch sân vẫn giữ nguyên.
              </p>
            </div>
          </div>
        </section>

        {/* Phần 3: Phân biệt Yêu cầu hoàn tiền vs Đã hoàn tiền */}
        <section className="space-y-4">
          <h2 className="text-lg font-bold text-ink flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-court-600" />
            3. Quy trình 3 giai đoạn Duyệt & Hoàn tiền minh bạch
          </h2>
          <div className="rounded-xl border border-border bg-surface p-5 space-y-4">
            <p className="text-xs text-muted leading-relaxed">
              Ngay khi tiếp nhận yêu cầu hủy hợp lệ, sân được giải phóng và hệ thống ghi nhận nguyên trạng mốc thời gian, phiên bản chính sách và số tiền dự kiến. Yêu cầu qua 3 giai đoạn:
            </p>

            <div className="space-y-3">
              <div className="rounded-lg bg-muted/10 p-3.5 border border-border/80">
                <div className="font-semibold text-ink text-xs mb-1">
                  1. Chờ duyệt hủy (đủ điều kiện tự duyệt sau 24 giờ, xử lý ở lần chạy kế tiếp)
                </div>
                <p className="text-xs text-muted leading-normal">
                  Chủ sân hoặc Quản trị viên kiểm tra và duyệt mức hoàn đã chốt. Nếu quá 24 giờ chưa duyệt tay và dữ liệu đối soát hợp lệ, tác vụ tự động hàng ngày ở lần chạy kế tiếp sẽ tự duyệt theo đúng số tiền đã chốt (các ca thiếu chứng từ sẽ đưa vào hàng đợi đối soát thủ công).
                </p>
              </div>

              <div className="rounded-lg bg-amber-50/70 p-3.5 border border-amber-200">
                <div className="font-semibold text-amber-900 text-xs mb-1">
                  2. Đã duyệt · Chờ hoàn tiền (hoặc Đã hủy, không hoàn tiền nếu mức hoàn = 0đ)
                </div>
                <p className="text-xs text-amber-800 leading-normal">
                  Nghĩa vụ hoàn đã được ghi nhận trên sổ hoàn tiền theo đúng giao dịch gốc, chờ bộ phận tài chính / chủ sân thực hiện chuyển khoản hoàn trả thực tế.
                </p>
              </div>

              <div className="rounded-lg bg-court-50/70 p-3.5 border border-court-200">
                <div className="font-semibold text-court-800 text-xs mb-1">
                  3. Đã hoàn tiền thành công (khi có mã chứng từ chi thực tế)
                </div>
                <p className="text-xs text-court-700 leading-normal">
                  Chủ sân hoặc bộ phận kế toán chỉ chuyển sang &quot;Đã hoàn tiền&quot; sau khi chuyển khoản thành công cho người thực trả và nhập mã chứng từ chi lên hệ thống.
                </p>
              </div>
            </div>

            <p className="text-[11px] text-muted italic">
              * Lưu ý: Tiền hoàn luôn được tách khỏi phí hủy HLV đã khấu trừ (nếu có) và hoàn trả theo đúng chứng từ giao dịch gốc.
            </p>
          </div>
        </section>

        {/* Phần 4: Sự cố bất khả kháng */}
        <section className="space-y-3">
          <h2 className="text-lg font-bold text-ink">4. Trường hợp bất khả kháng từ phía cơ sở</h2>
          <p className="text-xs text-muted leading-relaxed">
            Trong trường hợp cơ sở thể thao buộc phải dừng hoạt động đột xuất (sự cố mất điện diện rộng, thời tiết ngập lụt, lệnh khẩn cấp từ cơ quan chức năng), cơ sở sân cam kết sẽ chủ động liên hệ người chơi để sắp xếp dời lịch thi đấu sang ngày khác hoặc thực hiện hoàn trả 100% số tiền đơn đặt của khung giờ bị ảnh hưởng.
          </p>
        </section>

        {/* Phần 5: Liên hệ */}
        <section className="space-y-3 rounded-2xl border border-border bg-surface p-6">
          <h2 className="text-base font-bold text-ink">5. Bạn cần hỗ trợ thêm về đơn đặt sân?</h2>
          <p className="text-xs text-muted leading-relaxed">
            Nếu có bất kỳ vấn đề gì về tình trạng đơn hàng hoặc thắc mắc về tiến độ hoàn tiền, bạn có thể kiểm tra danh sách đơn tại trang{" "}
            <Link href="/bookings" className="text-court-600 font-semibold underline">
              Lịch sử đặt sân
            </Link>{" "}
            hoặc liên hệ nhân viên trực quầy của cơ sở qua số điện thoại hiển thị trên vé đặt.
          </p>
        </section>
      </div>
    </div>
  );
}
