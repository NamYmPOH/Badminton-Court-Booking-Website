import { z } from "zod";

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export const emailSchema = z
  .string()
  .trim()
  .min(1, "Vui lòng nhập địa chỉ email")
  .email("Địa chỉ email không hợp lệ");

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, "Mật khẩu tối thiểu 8 ký tự")
  .max(PASSWORD_MAX_LENGTH, "Mật khẩu tối đa 128 ký tự")
  .regex(/[a-zA-Z]/, "Mật khẩu phải chứa ít nhất 1 chữ cái")
  .regex(/[0-9]/, "Mật khẩu phải chứa ít nhất 1 số");

export interface PasswordStrengthState {
  hasMinLen: boolean;
  hasLetter: boolean;
  hasNumber: boolean;
  isStrong: boolean;
}

export function evaluatePasswordStrength(password: string): PasswordStrengthState {
  const hasMinLen = password.length >= PASSWORD_MIN_LENGTH;
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  return {
    hasMinLen,
    hasLetter,
    hasNumber,
    isStrong: hasMinLen && hasLetter && hasNumber && password.length <= PASSWORD_MAX_LENGTH,
  };
}

export const registerSchema = z.object({
  name: z.string().min(2, "Họ và tên tối thiểu 2 ký tự").max(100),
  phone: z
    .string()
    .regex(/^0[0-9]{9}$/, "Số điện thoại không hợp lệ (cần 10 chữ số bắt đầu bằng 0)"),
  password: passwordSchema,
  email: z.string().trim().email("Địa chỉ email không hợp lệ").optional().or(z.literal("")),
});

export const passwordResetRequestSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    confirmPassword: z.string().min(1, "Vui lòng nhập lại mật khẩu mới"),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: "Mật khẩu nhập lại không khớp",
    path: ["confirmPassword"],
  });

export const passwordResetConfirmSchema = z.object({
  token: z.string().trim().min(1, "Thiếu mã xác nhận đặt lại mật khẩu."),
});
