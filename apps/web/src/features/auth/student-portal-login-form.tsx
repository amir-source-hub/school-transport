'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clock3,
  RefreshCw,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { z } from 'zod';

import { Alert } from '@/components/feedback/alert';
import { Field } from '@/components/forms/field';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  normalizeMobileInput,
  placeCaretAfterPrefix,
} from '@/features/enrollment/input-normalizers';
import { normalizeDigits } from '@/features/enrollment/national-id';
import { ApiClientError } from '@/lib/api-client';
import { getApiErrorFeedback } from '@/lib/api-error-feedback';
import { requestParentOtp, verifyParentOtp } from './auth-api';
import { clearAuthSession, setAuthSession } from './auth-session';
import { setOnboardingState } from './onboarding-session';
import { safePortalPath } from './safe-next';

const phoneSchema = z.object({
  phoneNumber: z.string().regex(/^09\d{9}$/, 'شماره همراه را با قالب 09xxxxxxxxx وارد کنید.'),
});
type PhoneValues = z.infer<typeof phoneSchema>;
type LoginStep = 'phone' | 'code';

function currentTime() {
  return Date.now();
}

function FormError({ error }: { error: unknown }) {
  if (!error) return null;
  const feedback = getApiErrorFeedback(error);
  return (
    <Alert tone="danger" title={feedback.title}>
      {feedback.message}
      {feedback.requestId && (
        <span className="mt-1 block text-xs">شناسه پیگیری: {feedback.requestId}</span>
      )}
    </Alert>
  );
}

export function StudentPortalLoginForm({
  nextPath,
  enrollmentPath = '/onboarding/enrollments',
  audience = 'family',
  onStepChange,
}: {
  nextPath?: string;
  enrollmentPath?: string;
  audience?: 'family' | 'driver';
  onStepChange?: (step: LoginStep) => void;
}) {
  const router = useRouter();
  const reduceMotion = useReducedMotion();
  const [step, setStep] = useState<LoginStep>('phone');
  const [requestedPhone, setRequestedPhone] = useState('');
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState('');
  const [error, setError] = useState<unknown>();
  const [rememberMe, setRememberMe] = useState(false);
  const [expiresAt, setExpiresAt] = useState(0);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(0);
  const [busy, setBusy] = useState(false);
  const form = useForm<PhoneValues>({
    resolver: zodResolver(phoneSchema),
    defaultValues: { phoneNumber: '09' },
  });
  const role = audience === 'driver' ? 'DRIVER' : 'PARENT';
  const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const resendRemaining = Math.max(0, Math.ceil((resendAt - now) / 1000));

  useEffect(() => {
    if (step !== 'code') return;
    const timer = window.setInterval(() => setNow(currentTime()), 1000);
    return () => window.clearInterval(timer);
  }, [step]);

  const moveTo = (next: LoginStep) => {
    setStep(next);
    onStepChange?.(next);
    setError(undefined);
    setCodeError('');
  };

  const requestCode = async (phoneNumber: string) => {
    setBusy(true);
    setError(undefined);
    try {
      const response = await requestParentOtp(phoneNumber, role);
      const issuedAt = currentTime();
      const serverExpiry = new Date(response.data.expiresAt).getTime();
      setRequestedPhone(phoneNumber);
      setExpiresAt(Number.isFinite(serverExpiry) ? serverExpiry : issuedAt + 60_000);
      setResendAt(issuedAt + response.data.cooldownSeconds * 1000);
      setNow(issuedAt);
      setCode('');
      moveTo('code');
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  const submit = form.handleSubmit(async ({ phoneNumber }) => {
    if (step === 'phone') {
      if (phoneNumber === requestedPhone && currentTime() < expiresAt) {
        moveTo('code');
        return;
      }
      return requestCode(phoneNumber);
    }
    setError(undefined);
    setCodeError('');
    if (currentTime() >= expiresAt) {
      setNow(currentTime());
      setCodeError('اعتبار این کد تمام شده است. کد تازه بگیرید.');
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setCodeError('کد تأیید باید ۶ رقم باشد.');
      return;
    }
    setBusy(true);
    try {
      const response = await verifyParentOtp(requestedPhone, code, rememberMe, role);
      if (response.data.user === null) {
        clearAuthSession();
        setOnboardingState({
          sessionId: response.data.onboarding.sessionId,
          phoneNumber: requestedPhone,
          nationalId: response.data.onboarding.nationalId ?? null,
          expiresAt: response.data.onboarding.expiresAt,
          currentStep: response.data.onboarding.currentStep,
          portalRole: role,
        });
        router.replace(enrollmentPath);
        return;
      }
      setAuthSession(response.data.accessToken, response.data.user.role);
      router.replace(
        safePortalPath(
          nextPath,
          audience === 'driver' ? '/driver/dashboard' : '/student/dashboard',
        ),
      );
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.code === 'OTP_EXPIRED') {
        setExpiresAt(currentTime());
        setNow(currentTime());
        setCodeError('اعتبار این کد تمام شده است. کد تازه بگیرید.');
      } else if (caught instanceof ApiClientError && caught.code === 'OTP_INVALID') {
        setCodeError('کد واردشده درست نیست. دوباره بررسی کنید.');
      } else {
        setError(caught);
      }
    } finally {
      setBusy(false);
    }
  });

  const transition = reduceMotion ? { duration: 0 } : { duration: 0.22, ease: 'easeOut' as const };
  return (
    <form className="min-h-[22rem]" onSubmit={submit} noValidate>
      <AnimatePresence mode="wait" initial={false}>
        {step === 'phone' ? (
          <motion.div
            key="phone"
            initial={{ opacity: 0, x: reduceMotion ? 0 : 14 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: reduceMotion ? 0 : -14 }}
            transition={transition}
            className="space-y-6"
          >
            <div className="flex items-start gap-4">
              <span className="grid size-14 shrink-0 place-items-center rounded-2xl bg-primary-soft text-primary">
                <Smartphone className="size-7" aria-hidden />
              </span>
              <div className="pt-1">
                <p className="text-xs font-bold text-primary">مرحله ۱ از ۲</p>
                <h2 className="mt-1 text-xl font-black text-foreground">
                  {audience === 'driver' ? 'ورود راننده' : 'ورود خانواده'}
                </h2>
                <p className="mt-2 text-sm leading-7 text-muted">
                  شماره همراه خود را وارد کنید تا کد ورود برایتان پیامک شود.
                </p>
              </div>
            </div>
            <div className="h-1 overflow-hidden rounded-full bg-primary-soft" aria-hidden>
              <div className="h-full w-1/2 rounded-full bg-primary" />
            </div>
            <FormError error={error} />
            <Field
              label={audience === 'driver' ? 'شماره همراه راننده' : 'شماره همراه سرپرست'}
              htmlFor="auth-phone"
              required
              error={form.formState.errors.phoneNumber?.message}
            >
              <Input
                id="auth-phone"
                dir="ltr"
                inputMode="tel"
                autoComplete="tel"
                className="h-14 text-left text-lg font-bold tabular-nums"
                placeholder="09123456789"
                {...form.register('phoneNumber', {
                  onChange: (event) =>
                    form.setValue('phoneNumber', normalizeMobileInput(event.target.value), {
                      shouldValidate: form.formState.isSubmitted,
                    }),
                })}
                onFocus={(event) => placeCaretAfterPrefix(event.currentTarget, 2)}
              />
            </Field>
            <Checkbox
              checked={rememberMe}
              onChange={(event) => setRememberMe(event.target.checked)}
              label="در این دستگاه به خاطر بسپار (۷ روز)"
            />
            <Button
              className="w-full rounded-xl"
              size="lg"
              type="submit"
              disabled={busy}
              loading={busy}
            >
              {busy ? 'در حال ارسال کد…' : 'دریافت کد تأیید'}
              {!busy && <ArrowLeft className="size-5" aria-hidden />}
            </Button>
          </motion.div>
        ) : (
          <motion.div
            key="code"
            initial={{ opacity: 0, x: reduceMotion ? 0 : -14 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: reduceMotion ? 0 : 14 }}
            transition={transition}
            className="space-y-6"
          >
            <div className="flex items-start gap-4">
              <span className="grid size-14 shrink-0 place-items-center rounded-2xl bg-primary-soft text-primary">
                <ShieldCheck className="size-7" aria-hidden />
              </span>
              <div className="pt-1">
                <p className="text-xs font-bold text-primary">مرحله ۲ از ۲</p>
                <h2 className="mt-1 text-xl font-black text-foreground">کد تأیید را وارد کنید</h2>
                <p className="mt-2 text-sm leading-7 text-muted">
                  کد ۶ رقمی برای{' '}
                  <b dir="ltr" className="font-black text-foreground tabular-nums">
                    {requestedPhone}
                  </b>{' '}
                  پیامک شد.
                </p>
              </div>
            </div>
            <div className="h-1 overflow-hidden rounded-full bg-primary-soft" aria-hidden>
              <div className="h-full w-full rounded-full bg-primary" />
            </div>
            <FormError error={error} />
            <Field
              label="کد پیامک‌شده"
              htmlFor="auth-otp"
              required
              error={codeError || undefined}
              hint="کد را می‌توانید از پیامک کپی و اینجا جای‌گذاری کنید."
            >
              <Input
                id="auth-otp"
                dir="ltr"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                className="h-16 text-center text-2xl font-black tracking-[0.4em] tabular-nums"
                maxLength={6}
                value={code}
                aria-invalid={Boolean(codeError)}
                onChange={(event) => {
                  setCode(normalizeDigits(event.target.value).replace(/\D/g, '').slice(0, 6));
                  setCodeError('');
                }}
              />
            </Field>
            <div
              className={
                remaining > 0
                  ? 'flex items-center justify-center gap-2 rounded-xl bg-primary-soft px-4 py-3 text-sm font-bold text-primary'
                  : 'flex items-center justify-center gap-2 rounded-xl bg-amber-50 px-4 py-3 text-sm font-bold text-amber-800'
              }
              role="status"
            >
              <Clock3 className="size-4" aria-hidden />
              {remaining > 0
                ? `اعتبار کد: ${remaining} ثانیه`
                : 'اعتبار کد تمام شد؛ کد تازه بگیرید.'}
            </div>
            <Button
              className="w-full rounded-xl"
              size="lg"
              type="submit"
              disabled={busy || remaining === 0}
              loading={busy}
            >
              {busy ? 'در حال بررسی کد…' : 'تأیید کد و ادامه'}
              {!busy && <Check className="size-5" aria-hidden />}
            </Button>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-4">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => {
                  moveTo('phone');
                  setCode('');
                }}
              >
                <ArrowRight className="size-4" aria-hidden /> اصلاح شماره
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy || resendRemaining > 0}
                onClick={() => requestCode(requestedPhone)}
              >
                <RefreshCw className="size-4" aria-hidden />
                {resendRemaining > 0
                  ? `ارسال دوباره تا ${resendRemaining} ثانیه`
                  : 'ارسال دوباره کد'}
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </form>
  );
}
