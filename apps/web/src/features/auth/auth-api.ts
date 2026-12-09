import { apiRequest } from '@/lib/api-client';

export type AuthRole = 'PARENT' | 'ADMIN' | 'SCHOOL_MANAGER' | 'DRIVER';

export const PORTAL_PATH_BY_ROLE: Record<AuthRole, string> = {
  PARENT: '/student/dashboard',
  ADMIN: '/admin/dashboard',
  SCHOOL_MANAGER: '/manager/dashboard',
  DRIVER: '/driver/dashboard',
};

export type UiRoleIdentifier = 'STUDENT_PORTAL' | 'SCHOOL_MANAGER' | 'DRIVER_PORTAL';

type AuthUser = {
  id: string;
  username: string;
  phoneNumber: string;
  role: AuthRole;
  mustChangeCredentials?: boolean;
};

type LoginResponse = {
  user: AuthUser;
  accessToken: string;
};

export type OnboardingResponse = {
  user: null;
  onboarding: {
    sessionId: string;
    expiresAt: string;
    currentStep: string | null;
    nationalId?: string;
    portalRole: 'PARENT' | 'DRIVER';
  };
};

export type VerifyParentOtpResponse = LoginResponse | OnboardingResponse;

export function loginOrRegisterParent(phoneNumber: string, nationalId: string, rememberMe = false) {
  return apiRequest<VerifyParentOtpResponse>('/auth/parent/credentials', {
    method: 'POST',
    body: { phoneNumber, nationalId, rememberMe },
    timeoutMs: 10_000,
  });
}

export function loginOrRegisterDriver(phoneNumber: string, nationalId: string, rememberMe = false) {
  return apiRequest<VerifyParentOtpResponse>('/auth/driver/credentials', {
    method: 'POST',
    body: { phoneNumber, nationalId, rememberMe },
    timeoutMs: 10_000,
  });
}

export function requestParentOtp(phoneNumber: string, role: 'PARENT' | 'DRIVER' = 'PARENT') {
  return apiRequest<{
    expiresAt: string;
    cooldownSeconds: number;
    developmentCode?: string;
    accountExists?: boolean;
  }>('/auth/request-otp', {
    method: 'POST',
    body: { phoneNumber, role },
    timeoutMs: 10_000,
  });
}

export function verifyParentOtp(
  phoneNumber: string,
  code: string,
  rememberMe = false,
  role: 'PARENT' | 'DRIVER' = 'PARENT',
) {
  return apiRequest<VerifyParentOtpResponse>('/auth/verify-otp', {
    method: 'POST',
    body: { phoneNumber, code, role, rememberMe },
    timeoutMs: 10_000,
  });
}

export type AdminChallengeResponse = {
  challengeId: string;
  expiresAt: string;
  cooldownSeconds: number;
  developmentCode?: string;
};

export function requestAdminPasswordChallenge(username: string, password: string) {
  return apiRequest<AdminChallengeResponse>('/auth/admin/password-challenge', {
    method: 'POST',
    body: { username, password },
    timeoutMs: 10_000,
  });
}

export function verifyAdminOtp(challengeId: string, code: string, rememberMe = false) {
  return apiRequest<LoginResponse>('/auth/admin/verify-otp', {
    method: 'POST',
    body: { challengeId, code, rememberMe },
    timeoutMs: 10_000,
  });
}

export function loginAdmin(username: string, password: string, rememberMe = false) {
  return apiRequest<LoginResponse>('/auth/admin/login', {
    method: 'POST',
    body: { username, password, rememberMe },
    timeoutMs: 10_000,
  });
}

export function loginManager(username: string, password: string, rememberMe = false) {
  return apiRequest<LoginResponse>('/auth/manager/login', {
    method: 'POST',
    body: { username, password, rememberMe },
    timeoutMs: 10_000,
  });
}

export function logout() {
  return apiRequest<{ loggedOut: true }>('/auth/logout', {
    method: 'POST',
    timeoutMs: 10_000,
  });
}
