import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminLoginForm, LoginForm } from './auth-forms';

const navigation = vi.hoisted(() => ({ replace: vi.fn() }));
const authApi = vi.hoisted(() => ({
  requestParentOtp: vi.fn(),
  verifyParentOtp: vi.fn(),
  loginAdmin: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => navigation }));
vi.mock('./auth-api', () => authApi);

function usernameField() {
  return screen.getByLabelText((label, element) => {
    const el = element as HTMLElement;
    return el.tagName === 'INPUT' && label.trim().startsWith('نام کاربری');
  });
}

function passwordField() {
  return screen.getByLabelText((label, element) => {
    const el = element as HTMLElement;
    return el.tagName === 'INPUT' && el.getAttribute('type') === 'password';
  });
}

beforeEach(() => {
  navigation.replace.mockReset();
  authApi.requestParentOtp.mockReset();
  authApi.verifyParentOtp.mockReset();
  authApi.loginAdmin.mockReset();
});

describe('family OTP authentication', () => {
  it('replaces the phone step with the code step and can return to edit the number', async () => {
    authApi.requestParentOtp.mockResolvedValue({
      data: { cooldownSeconds: 60, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    const user = userEvent.setup();
    render(<LoginForm />);
    await user.clear(screen.getByLabelText(/شماره همراه سرپرست/));
    await user.type(screen.getByLabelText(/شماره همراه سرپرست/), '09123456789');
    await user.click(screen.getByRole('button', { name: 'دریافت کد تأیید' }));
    expect(await screen.findByLabelText(/کد پیامک‌شده/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/شماره همراه سرپرست/)).not.toBeInTheDocument();
    expect(screen.getByText(/اعتبار کد:/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /اصلاح شماره/ }));
    expect(await screen.findByLabelText(/شماره همراه سرپرست/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/کد پیامک‌شده/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'دریافت کد تأیید' }));
    expect(await screen.findByLabelText(/کد پیامک‌شده/)).toBeInTheDocument();
    expect(authApi.requestParentOtp).toHaveBeenCalledTimes(1);
  });

  it('starts enrollment after verifying the guardian phone', async () => {
    authApi.requestParentOtp.mockResolvedValue({ data: { cooldownSeconds: 60 } });
    authApi.verifyParentOtp.mockResolvedValue({
      data: {
        user: null,
        onboarding: {
          sessionId: 'onboarding-1',
          expiresAt: '2026-08-20T00:00:00.000Z',
          currentStep: null,
        },
      },
    });
    const user = userEvent.setup();
    render(<LoginForm />);

    await user.clear(screen.getByLabelText(/شماره همراه سرپرست/));
    await user.type(screen.getByLabelText(/شماره همراه سرپرست/), '09123456789');
    await user.click(screen.getByRole('button', { name: 'دریافت کد تأیید' }));
    await user.type(await screen.findByLabelText(/کد پیامک‌شده/), '123456');
    await user.click(screen.getByRole('button', { name: 'تأیید کد و ادامه' }));

    expect(authApi.requestParentOtp).toHaveBeenCalledWith('09123456789', 'PARENT');
    expect(authApi.verifyParentOtp).toHaveBeenCalledWith('09123456789', '123456', false, 'PARENT');
    expect(navigation.replace).toHaveBeenCalledWith('/onboarding/enrollments');
  });

  it('opens the panel for an existing family after OTP verification', async () => {
    authApi.requestParentOtp.mockResolvedValue({ data: { cooldownSeconds: 60 } });
    authApi.verifyParentOtp.mockResolvedValue({
      data: {
        user: { id: 'family-1', username: 'family', phoneNumber: '09123456789', role: 'PARENT' },
        accessToken: 'access-token',
      },
    });
    const user = userEvent.setup();
    render(<LoginForm />);
    await user.clear(screen.getByLabelText(/شماره همراه سرپرست/));
    await user.type(screen.getByLabelText(/شماره همراه سرپرست/), '09123456789');
    await user.click(screen.getByRole('button', { name: 'دریافت کد تأیید' }));
    await user.type(await screen.findByLabelText(/کد پیامک‌شده/), '123456');
    await user.click(screen.getByRole('button', { name: 'تأیید کد و ادامه' }));
    expect(navigation.replace).toHaveBeenCalledWith('/student/dashboard');
  });
});

describe('admin credential authentication', () => {
  it('logs in with username and password without requesting an OTP', async () => {
    authApi.loginAdmin.mockResolvedValue({
      data: {
        user: { id: 'admin-1', username: 'admin', phoneNumber: '09120000000', role: 'ADMIN' },
        accessToken: 'admin-token',
      },
    });
    const user = userEvent.setup();
    render(<AdminLoginForm />);
    await user.type(usernameField(), 'admin');
    await user.type(passwordField(), 'secret');
    await user.click(screen.getByRole('button', { name: 'ورود به پنل مدیریت' }));
    expect(authApi.loginAdmin).toHaveBeenCalledWith('admin', 'secret', false);
    expect(navigation.replace).toHaveBeenCalledWith('/admin/dashboard');
  });
});
