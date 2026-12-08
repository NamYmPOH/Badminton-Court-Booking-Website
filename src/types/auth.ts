export type UserRole = "CUSTOMER" | "STAFF" | "OWNER" | "ADMIN";
export type UserStatus = "ACTIVE" | "BLOCKED";

export interface AuthUser {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  emailVerified?: string | null;
  role: UserRole;
  status: UserStatus;
  loyaltyPoints: number;
  image: string | null;
  // Vai trò HLV đi kèm vai trò chính: ACTIVE nghĩa là đã được admin duyệt làm HLV.
  coachStatus?: "PENDING" | "ACTIVE" | "SUSPENDED" | "REJECTED" | null;
}

export interface RegisterInput {
  name: string;
  phone: string;
  password: string;
  email?: string;
}

export interface LoginInput {
  identifier: string; // phone or email
  password: string;
}

export interface AuthResponse {
  user: AuthUser;
  token?: string;
}
