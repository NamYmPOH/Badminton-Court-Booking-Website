// Bộ lọc nhanh theo từng tab quản trị; dùng chung cho API (kiểm tra hợp lệ) và giao diện (hiển thị nút lọc).
export const ADMIN_STATUS_FILTERS = {
  venues: ["PENDING", "ACTIVE", "SUSPENDED"],
  coaches: ["PENDING", "ACTIVE", "SUSPENDED", "REJECTED"],
  partners: ["PENDING", "ACTIVE", "SUSPENDED", "REJECTED"],
  bookings: ["PENDING_PAYMENT", "CONFIRMED", "CHECKED_IN", "COMPLETED", "CANCELLED", "EXPIRED", "NO_SHOW"],
  payments: ["PENDING", "PAID", "FAILED", "REFUND_PENDING", "REFUNDED"],
  incidents: ["PENDING", "APPROVED", "REJECTED", "MANUAL_REVIEW"],
  // Tab tài khoản lọc theo vai trò thay vì trạng thái.
  users: ["CUSTOMER", "STAFF", "OWNER", "ADMIN"],
} as const satisfies Record<string, readonly string[]>;

export const ADMIN_SEARCH_PLACEHOLDERS: Record<string, string> = {
  venues: "Tìm tên cơ sở, địa chỉ hoặc chủ sân…",
  coaches: "Tìm tên, SĐT hoặc email HLV…",
  partners: "Tìm tên, mã định danh hoặc liên hệ đối tác…",
  bookings: "Tìm mã đơn DATSAN, tên hoặc SĐT khách…",
  payments: "Tìm mã giao dịch, mã đơn hoặc tên khách…",
  receipts: "Tìm mã giao dịch, mã đơn hoặc nội dung CK…",
  incidents: "Tìm mã đơn, tên hoặc SĐT khách báo sự cố…",
  users: "Tìm tên, email hoặc SĐT tài khoản…",
  audit: "Tìm người thao tác, hành động hoặc mã đối tượng…",
};

export function isAdminStatusFilter(tab: string, status: string) {
  const options = (ADMIN_STATUS_FILTERS as Record<string, readonly string[]>)[tab];
  return Boolean(options?.includes(status));
}
