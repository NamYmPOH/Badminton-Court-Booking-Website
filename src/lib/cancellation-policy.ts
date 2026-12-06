// SmashBook — Chính sách Hủy lịch, Hoàn tiền và Đổi lịch (§6.2, §9.5)
// Quy định theo múi giờ Việt Nam UTC+7:
// - Phiên bản mới ("2026-v2", đơn cá nhân & đơn nhóm mới):
//   + >= 24 giờ: hoàn 100%
//   + Từ ngưỡng cuối (4h cho Thành viên đã xác thực email / 6h cho Vãng lai) đến dưới 24 giờ: hoàn 50%
//   + Dưới ngưỡng cuối hoặc đã bắt đầu/qua giờ: hoàn 0%
// - Phiên bản nhóm cũ ("2026-v1-group"):
//   + > 24 giờ: hoàn 100%
//   + Từ 12 giờ đến đúng 24 giờ (12h <= h <= 24h): hoàn 50%
//   + Dưới 12 giờ: hoàn 0%
// - Quyền tự hủy online được kiểm tra tách biệt theo Venue.cancelBeforeHours.

export const CANCELLATION_POLICY_VERSION = "2026-v2";
export const LEGACY_INDIVIDUAL_POLICY_VERSION = "2026-v1";
export const LEGACY_GROUP_POLICY_VERSION = "2026-v1-group";
export const MEMBER_REFUND_CUTOFF_HOURS = 4;
export const WALKIN_REFUND_CUTOFF_HOURS = 6;
export const LEGACY_GROUP_REFUND_CUTOFF_HOURS = 12;
export const RESCHEDULE_MIN_HOURS_BEFORE = 6;

export type CustomerTier = "MEMBER" | "WALK_IN";

export interface CancellationTimeInfo {
  firstSlotStartsAt: Date;
  firstSlotDateStr: string;
  firstSlotTimeStr: string;
  diffMs: number;
  diffHours: number;
  isPastOrStarted: boolean;
}

export interface PolicyEvaluationOptions {
  policyVersion?: string | null;
  minTierHours?: number | null;
  customerTier?: CustomerTier | string | null;
  now?: Date;
}

export interface CancellationPolicyResult {
  policyVersion: string;
  customerTier: CustomerTier;
  minTierHours: number;
  firstSlotStartsAt: Date;
  requestedAt: Date;
  diffHours: number;
  refundRate: number; // 100, 50, hoặc 0
  availableToRefund: number; // Tiền sân thực thu hợp lệ còn có thể duyệt hoàn
  expectedRefundAmount: number; // Số tiền dự kiến hoàn
  nonRefundableAmount: number; // Khoản không được hoàn
  calculation: {
    firstSlotStartsAt: string;
    requestedAt: string;
    hoursRemaining: number;
    refundRate: number;
    policyVersion: string;
    customerTier: CustomerTier;
    minTierHours: number;
    availableBefore: number;
    expectedRefund: number;
    nonRefundable: number;
    summary: string;
  };
}

export interface SelfCancellationEligibility {
  allowed: boolean;
  code?: "INVALID_STATUS" | "ALREADY_REQUESTED" | "NO_SLOTS" | "PAST_OR_STARTED" | "PAST_CANCEL_DEADLINE";
  reason?: string;
  cancelBeforeHours: number;
  timeInfo: CancellationTimeInfo | null;
}

export interface CustomerCoachCancellationResult {
  policyVersion: string;
  coachStartsAt: Date;
  requestedAt: Date;
  diffHours: number;
  isPastOrStarted: boolean;
  refundRate: number; // 100, 50, hoặc 0
  coachFee: number;
  expectedRefundAmount: number;
  forfeitedFee: number;
  calculation: {
    coachStartsAt: string;
    requestedAt: string;
    hoursRemaining: number;
    refundRate: number;
    coachFee: number;
    expectedRefund: number;
    forfeitedFee: number;
    summary: string;
  };
}

/**
 * Snapshot loại khách lúc tạo đơn dựa trên trạng thái xác thực email của tài khoản.
 * Việc xác thực email về sau không làm thay đổi chính sách của đơn đã đặt trước đó.
 */
export function resolveCustomerTierSnapshot(user?: {
  emailVerified?: Date | string | null;
} | null): { customerTier: CustomerTier; refundTierCutoffHours: 4 | 6 } {
  if (user?.emailVerified) {
    return {
      customerTier: "MEMBER",
      refundTierCutoffHours: MEMBER_REFUND_CUTOFF_HOURS,
    };
  }
  return {
    customerTier: "WALK_IN",
    refundTierCutoffHours: WALKIN_REFUND_CUTOFF_HOURS,
  };
}

/**
 * Xác định phiên bản chính sách và ngưỡng giờ cuối (4h / 6h / 12h) đang áp dụng cho một đơn.
 */
export function resolveEffectivePolicyContext(
  booking: {
    policyVersion?: string | null;
    cancelPolicyVersion?: string | null;
    customerTier?: string | null;
    refundTierCutoffHours?: number | null;
    group?: { policyVersion?: string | null } | null;
  },
  explicitGroup?: { policyVersion?: string | null } | null
): { policyVersion: string; minTierHours: number; customerTier: CustomerTier } {
  const group = explicitGroup ?? booking.group ?? null;
  const isGroup = Boolean(group);

  let policyVersion: string;
  if (group) {
    if (group.policyVersion) {
      policyVersion = group.policyVersion;
    } else if (booking.policyVersion === CANCELLATION_POLICY_VERSION) {
      policyVersion = CANCELLATION_POLICY_VERSION;
    } else {
      policyVersion = LEGACY_GROUP_POLICY_VERSION;
    }
  } else {
    policyVersion =
      booking.policyVersion ||
      booking.cancelPolicyVersion ||
      LEGACY_INDIVIDUAL_POLICY_VERSION;
  }

  const customerTier: CustomerTier =
    booking.customerTier === "MEMBER" ? "MEMBER" : "WALK_IN";

  let minTierHours: number;
  if (policyVersion === LEGACY_GROUP_POLICY_VERSION) {
    minTierHours = LEGACY_GROUP_REFUND_CUTOFF_HOURS;
  } else if (
    booking.refundTierCutoffHours === MEMBER_REFUND_CUTOFF_HOURS ||
    booking.customerTier === "MEMBER"
  ) {
    minTierHours = MEMBER_REFUND_CUTOFF_HOURS;
  } else {
    minTierHours = WALKIN_REFUND_CUTOFF_HOURS;
  }

  return { policyVersion, minTierHours, customerTier };
}

/**
 * Trích xuất timestamp chính xác theo múi giờ Việt Nam (UTC+7) cho một slot đặt sân.
 * Giữ nguyên mốc giờ thực tế của sân bất kể server chạy ở múi giờ nào.
 */
export function calculateSlotTimestamp(date: Date | string, startMin: number): number {
  const dateStr =
    typeof date === "string"
      ? date.slice(0, 10)
      : new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Ho_Chi_Minh",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(date);
  return new Date(`${dateStr}T00:00:00+07:00`).getTime() + startMin * 60000;
}

/**
 * Xác định giờ bắt đầu chơi đầu tiên của toàn bộ đơn đặt sân.
 */
export function getFirstSlotStartsAt(
  items: Array<{ date: Date | string; startMin: number }>
): Date | null {
  if (!items || items.length === 0) return null;
  const timestamps = items.map((i) => calculateSlotTimestamp(i.date, i.startMin));
  const minTs = Math.min(...timestamps);
  return new Date(minTs);
}

/**
 * Phân tích thời gian còn lại từ thời điểm yêu cầu (now trên server) đến giờ chơi đầu tiên.
 */
export function analyzeCancellationTime(
  items: Array<{ date: Date | string; startMin: number }>,
  now = new Date()
): CancellationTimeInfo | null {
  const firstSlotStartsAt = getFirstSlotStartsAt(items);
  if (!firstSlotStartsAt) return null;

  const diffMs = firstSlotStartsAt.getTime() - now.getTime();
  const diffHours = diffMs / 3600000;
  const isPastOrStarted = diffMs <= 0;

  const firstSlotDateStr = new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(firstSlotStartsAt);

  const hours = Math.floor(
    new Date(firstSlotStartsAt.getTime() + 7 * 3600000).getUTCHours()
  );
  const minutes = Math.floor(
    new Date(firstSlotStartsAt.getTime() + 7 * 3600000).getUTCMinutes()
  );
  const firstSlotTimeStr = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;

  return {
    firstSlotStartsAt,
    firstSlotDateStr,
    firstSlotTimeStr,
    diffMs,
    diffHours,
    isPastOrStarted,
  };
}

/**
 * Kiểm tra quyền tự hủy online tách biệt khỏi công thức tính tỷ lệ hoàn tiền.
 * - Đơn PENDING_PAYMENT chưa thu tiền: khách được tự hủy mọi lúc trước giờ chơi để nhả sân.
 * - Đơn CONFIRMED hoặc đã thu tiền: bắt buộc hoursRemaining >= venue.cancelBeforeHours (theo giờ server).
 */
export function checkSelfCancellationEligibility(params: {
  status: string;
  cancelRequestedAt?: Date | string | null;
  items: Array<{ date: Date | string; startMin: number }>;
  cancelBeforeHours?: number | null;
  hasPaidMoney: boolean;
  isOwnerOrAdmin: boolean;
  now?: Date;
}): SelfCancellationEligibility {
  const now = params.now ?? new Date();
  const cancelBeforeHours = Math.max(
    0,
    typeof params.cancelBeforeHours === "number" && Number.isFinite(params.cancelBeforeHours)
      ? params.cancelBeforeHours
      : 0
  );
  const timeInfo = analyzeCancellationTime(params.items, now);

  if (params.cancelRequestedAt) {
    return {
      allowed: false,
      code: "ALREADY_REQUESTED",
      reason: "Đơn đã có yêu cầu hủy đang xử lý.",
      cancelBeforeHours,
      timeInfo,
    };
  }

  if (!["PENDING_PAYMENT", "CONFIRMED"].includes(params.status)) {
    return {
      allowed: false,
      code: "INVALID_STATUS",
      reason: "Đơn đã kết thúc, đang sử dụng hoặc đã bị hủy.",
      cancelBeforeHours,
      timeInfo,
    };
  }

  if (!timeInfo) {
    return {
      allowed: false,
      code: "NO_SLOTS",
      reason: "Đơn không có thông tin khung giờ hợp lệ.",
      cancelBeforeHours,
      timeInfo: null,
    };
  }

  if (params.isOwnerOrAdmin) {
    return {
      allowed: true,
      cancelBeforeHours,
      timeInfo,
    };
  }

  if (timeInfo.isPastOrStarted) {
    return {
      allowed: false,
      code: "PAST_OR_STARTED",
      reason: "Đơn đã đến hoặc qua giờ chơi. Không thể tự hủy bằng luồng khách hàng.",
      cancelBeforeHours,
      timeInfo,
    };
  }

  // Đơn giữ chỗ chưa thu đồng nào được phép tự hủy trước giờ chơi để giải phóng sân ngay
  if (params.status === "PENDING_PAYMENT" && !params.hasPaidMoney) {
    return {
      allowed: true,
      cancelBeforeHours,
      timeInfo,
    };
  }

  if (timeInfo.diffHours < cancelBeforeHours) {
    return {
      allowed: false,
      code: "PAST_CANCEL_DEADLINE",
      reason: `Đã quá hạn tự hủy trực tuyến (cơ sở yêu cầu hủy trước giờ chơi tối thiểu ${cancelBeforeHours} giờ). Vui lòng liên hệ trực tiếp cơ sở sân để được hỗ trợ.`,
      cancelBeforeHours,
      timeInfo,
    };
  }

  return {
    allowed: true,
    cancelBeforeHours,
    timeInfo,
  };
}

/**
 * Xác định tỷ lệ hoàn tiền theo phiên bản chính sách và ngưỡng cuối (4h / 6h / 12h):
 * - Nhóm cũ ("2026-v1-group"): > 24h: 100%; từ 12h đến đúng 24h: 50%; < 12h: 0%.
 * - Bản chuẩn / mới: >= 24h: 100%; từ minTierHours (4h hoặc 6h) đến < 24h: 50%; < minTierHours: 0%.
 */
export function determineRefundRate(
  diffHours: number,
  isPastOrStarted: boolean,
  options?: { policyVersion?: string | null; minTierHours?: number | null }
): number {
  if (isPastOrStarted) {
    return 0;
  }

  if (options?.policyVersion === LEGACY_GROUP_POLICY_VERSION) {
    if (diffHours > 24) return 100;
    if (diffHours >= LEGACY_GROUP_REFUND_CUTOFF_HOURS) return 50;
    return 0;
  }

  const cutoff =
    options?.minTierHours === MEMBER_REFUND_CUTOFF_HOURS
      ? MEMBER_REFUND_CUTOFF_HOURS
      : WALKIN_REFUND_CUTOFF_HOURS;

  if (diffHours < cutoff) {
    return 0;
  }
  if (diffHours >= 24) {
    return 100;
  }
  return 50;
}

/**
 * Tính toán đầy đủ kết quả chính sách hủy lịch và phân bổ số tiền hoàn bảo toàn số nguyên VND.
 * Luôn tính trên số tiền sân thực thu hợp lệ còn có thể hoàn (availableToRefund).
 */
export function evaluateCancellationPolicy(
  items: Array<{ date: Date | string; startMin: number }>,
  availableToRefund: number,
  nowOrOptions: Date | PolicyEvaluationOptions = new Date(),
  maybeNow?: Date
): CancellationPolicyResult {
  const opts: PolicyEvaluationOptions =
    nowOrOptions instanceof Date ? { now: nowOrOptions } : nowOrOptions;
  const now = maybeNow ?? opts.now ?? new Date();
  const policyVersion = opts.policyVersion || CANCELLATION_POLICY_VERSION;
  const minTierHours =
    opts.minTierHours === LEGACY_GROUP_REFUND_CUTOFF_HOURS ||
    policyVersion === LEGACY_GROUP_POLICY_VERSION
      ? LEGACY_GROUP_REFUND_CUTOFF_HOURS
      : opts.minTierHours === MEMBER_REFUND_CUTOFF_HOURS ||
        opts.customerTier === "MEMBER"
      ? MEMBER_REFUND_CUTOFF_HOURS
      : WALKIN_REFUND_CUTOFF_HOURS;
  const customerTier: CustomerTier =
    opts.customerTier === "MEMBER" || minTierHours === MEMBER_REFUND_CUTOFF_HOURS
      ? "MEMBER"
      : "WALK_IN";

  const timeInfo = analyzeCancellationTime(items, now);
  const requestedAt = now;
  const firstSlotStartsAt = timeInfo ? timeInfo.firstSlotStartsAt : now;
  const diffHours = timeInfo ? timeInfo.diffHours : 0;
  const isPastOrStarted = timeInfo ? timeInfo.isPastOrStarted : true;

  const refundRate = determineRefundRate(diffHours, isPastOrStarted, {
    policyVersion,
    minTierHours,
  });

  const safeAvailable = Math.max(0, availableToRefund);
  let expectedRefundAmount = 0;
  if (refundRate === 100) {
    expectedRefundAmount = safeAvailable;
  } else if (refundRate === 50) {
    expectedRefundAmount = Math.floor(safeAvailable * 0.5);
  } else {
    expectedRefundAmount = 0;
  }

  const nonRefundableAmount = Math.max(0, safeAvailable - expectedRefundAmount);
  const roundedHours = Math.round(diffHours * 10) / 10;

  let summary: string;
  if (isPastOrStarted) {
    summary = "Đơn đã đến hoặc qua giờ chơi: Hoàn 0%.";
  } else if (policyVersion === LEGACY_GROUP_POLICY_VERSION) {
    summary =
      refundRate === 100
        ? `Còn ${roundedHours} giờ trước giờ chơi (> 24h theo chính sách nhóm cũ): Hoàn 100% tiền thực thu hợp lệ.`
        : refundRate === 50
        ? `Còn ${roundedHours} giờ trước giờ chơi (12h – 24h theo chính sách nhóm cũ): Hoàn 50% tiền thực thu hợp lệ.`
        : `Còn ${roundedHours} giờ trước giờ chơi (< 12h theo chính sách nhóm cũ): Hoàn 0%.`;
  } else {
    const tierNote = customerTier === "MEMBER" ? "Thành viên ≥ 4h" : "Vãng lai ≥ 6h";
    summary =
      refundRate === 100
        ? `Còn ${roundedHours} giờ trước giờ chơi (≥ 24h): Hoàn 100% tiền thực thu hợp lệ.`
        : refundRate === 50
        ? `Còn ${roundedHours} giờ trước giờ chơi (${minTierHours}h – dưới 24h, ${tierNote}): Hoàn 50% tiền thực thu hợp lệ.`
        : `Còn ${roundedHours} giờ trước giờ chơi (dưới ${minTierHours}h): Hoàn 0% theo chính sách.`;
  }

  return {
    policyVersion,
    customerTier,
    minTierHours,
    firstSlotStartsAt,
    requestedAt,
    diffHours: roundedHours,
    refundRate,
    availableToRefund: safeAvailable,
    expectedRefundAmount,
    nonRefundableAmount,
    calculation: {
      firstSlotStartsAt: firstSlotStartsAt.toISOString(),
      requestedAt: requestedAt.toISOString(),
      hoursRemaining: roundedHours,
      refundRate,
      policyVersion,
      customerTier,
      minTierHours,
      availableBefore: safeAvailable,
      expectedRefund: expectedRefundAmount,
      nonRefundable: nonRefundableAmount,
      summary,
    },
  };
}

/**
 * Tính chính sách khách tự hủy riêng HLV (giữ nguyên sân):
 * Luôn dùng mốc 24/6 giờ theo giờ bắt đầu buổi dạy. Dù < 6h (0%) vẫn cho báo hủy để giải phóng lịch HLV.
 */
export function evaluateCustomerCoachCancellation(
  coachStartsAt: Date,
  coachFee: number,
  now = new Date()
): CustomerCoachCancellationResult {
  const diffMs = coachStartsAt.getTime() - now.getTime();
  const diffHours = diffMs / 3600000;
  const isPastOrStarted = diffMs <= 0;

  const refundRate = determineRefundRate(diffHours, isPastOrStarted, {
    policyVersion: CANCELLATION_POLICY_VERSION,
    minTierHours: WALKIN_REFUND_CUTOFF_HOURS,
  });

  const safeFee = Math.max(0, coachFee);
  const expectedRefundAmount =
    refundRate === 100
      ? safeFee
      : refundRate === 50
      ? Math.floor(safeFee * 0.5)
      : 0;
  const forfeitedFee = Math.max(0, safeFee - expectedRefundAmount);
  const roundedHours = Math.round(diffHours * 10) / 10;

  const summary = isPastOrStarted
    ? "Buổi dạy đã bắt đầu hoặc qua giờ: không thể hủy riêng HLV."
    : refundRate === 100
    ? `Hủy trước ${roundedHours} giờ (≥ 24h): Hoàn 100% phí HLV (${expectedRefundAmount.toLocaleString("vi-VN")}đ), sân vẫn được giữ.`
    : refundRate === 50
    ? `Hủy trước ${roundedHours} giờ (6h – dưới 24h): Sân vẫn được giữ. Hoàn ${expectedRefundAmount.toLocaleString("vi-VN")}đ phí HLV, ${forfeitedFee.toLocaleString("vi-VN")}đ còn lại là phí hủy.`
    : `Hủy trước ${roundedHours} giờ (dưới 6h): Sân vẫn được giữ. Hoàn 0đ phí HLV, ${forfeitedFee.toLocaleString("vi-VN")}đ là phí hủy HLV.`;

  return {
    policyVersion: CANCELLATION_POLICY_VERSION,
    coachStartsAt,
    requestedAt: now,
    diffHours: roundedHours,
    isPastOrStarted,
    refundRate,
    coachFee: safeFee,
    expectedRefundAmount,
    forfeitedFee,
    calculation: {
      coachStartsAt: coachStartsAt.toISOString(),
      requestedAt: now.toISOString(),
      hoursRemaining: roundedHours,
      refundRate,
      coachFee: safeFee,
      expectedRefund: expectedRefundAmount,
      forfeitedFee,
      summary,
    },
  };
}

/**
 * Kiểm tra điều kiện khách yêu cầu đổi lịch:
 * - Chỉ được yêu cầu khi còn ít nhất 6 giờ trước giờ chơi đầu tiên.
 */
export function checkRescheduleEligibility(
  items: Array<{ date: Date | string; startMin: number }>,
  now = new Date()
): { eligible: boolean; diffHours: number; reason?: string } {
  const timeInfo = analyzeCancellationTime(items, now);
  if (!timeInfo) {
    return { eligible: false, diffHours: 0, reason: "Đơn không có thông tin khung giờ hợp lệ." };
  }

  if (timeInfo.isPastOrStarted || timeInfo.diffHours < RESCHEDULE_MIN_HOURS_BEFORE) {
    const roundedHours = Math.round(timeInfo.diffHours * 10) / 10;
    return {
      eligible: false,
      diffHours: roundedHours,
      reason: `Chỉ được đổi lịch trước giờ chơi ít nhất 6 giờ (hiện tại còn ${roundedHours} giờ).`,
    };
  }

  return {
    eligible: true,
    diffHours: Math.round(timeInfo.diffHours * 10) / 10,
  };
}
