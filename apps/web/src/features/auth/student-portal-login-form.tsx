'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { ArrowLeft, Check, RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';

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
import { getApiErrorFeedback } from '@/lib/api-error-feedback';
import { requestParentOtp, verifyParentOtp } from './auth-api';
import { clearAuthSession, setAuthSession } from './auth-session';
import { setOnboardingState } from './onboarding-session';
import { safePortalPath } from './safe-next';

const parentCredentialsSchema = z.object({
  phoneNumber: z.string().regex(/^09\d{9}$/, 'شماره همراه را با قالب 09xxxxxxxxx وارد کنید.'),
});

type ParentCredentials = z.infer<typeof parentCredentialsSchema>;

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
}: {
  nextPath?: string;
  enrollmentPath?: string;
  audience?: 'family' | 'driver';
}) {
  const router = useRouter();
  const [error, setError] = useState<unknown>();
  const [rememberMe, setRememberMe] = useState(false);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState('');
  const [otpRequested, setOtpRequested] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState(false);
  const form = useForm<ParentCredentials>({
    resolver: zodResolver(parentCredentialsSchema),
    defaultValues: { phoneNumber: '09' },
  });
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);
  const submit = form.handleSubmit(async ({ phoneNumber }) => {
    setError(undefined);
    setCodeError('');
    setBusy(true);
    try {
      const role = audience === 'driver' ? 'DRIVER' : 'PARENT';
      if (!otpRequested) {
        const response = await requestParentOtp(phoneNumber, role);
        setOtpRequested(true);
        setCooldown(response.data.cooldownSeconds);
        return;
      }
      if (!/^\d{6}$/.test(code)) {
        setCodeError('کد تأیید باید ۶ رقم باشد.');
        return;
      }
      const response = await verifyParentOtp(phoneNumber, code, rememberMe, role);
      if (response.data.user === null) {
        clearAuthSession();
        setOnboardingState({
          sessionId: response.data.onboarding.sessionId,
          phoneNumber,
          nationalId: response.data.onboarding.nationalId ?? null,
          expiresAt: response.data.onboarding.expiresAt,
          currentStep: response.data.onboarding.currentStep,
          portalRole: audience === 'driver' ? 'DRIVER' : 'PARENT',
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
      setError(caught);
    } finally {
      setBusy(false);
    }
  });

  return (
    <form className="space-y-5" onSubmit={submit} noValidate>
      <div className="rounded-2xl border border-primary/15 bg-gradient-to-l from-primary-soft/80 to-white p-4 sm:p-5">
        <div className="flex items-center gap-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-primary text-white shadow-sm">
            {otpRequested ? (
              <ShieldCheck className="size-5" aria-hidden />
            ) : (
              <Smartphone className="size-5" aria-hidden />
            )}
          </span>
          <div>
            <p className="text-base font-black text-foreground">
              {otpRequested
                ? 'تأیید شماره همراه'
                : audience === 'driver'
                  ? 'ورود راننده'
                  : 'ورود خانواده'}
            </p>
            <p className="mt-0.5 text-sm leading-6 text-muted">
              {otpRequested
                ? 'کد ۶ رقمی ارسال‌شده را وارد کنید.'
                : 'برای ورود یا شروع ثبت‌نام، شماره همراه خود را وارد کنید.'}
            </p>
          </div>
        </div>
        <div
          className="mt-4 flex items-center gap-2 text-xs font-bold"
          aria-label={otpRequested ? 'مرحله دوم از دو مرحله' : 'مرحله اول از دو مرحله'}
        >
          <span className="flex items-center gap-1.5 text-primary">
            <span className="grid size-5 place-items-center rounded-full bg-primary text-white">
              {otpRequested ? <Check className="size-3" aria-hidden /> : '۱'}
            </span>{' '}
            شماره همراه
          </span>
          <span className="h-px flex-1 bg-primary/20" aria-hidden />
          <span
            className={
              otpRequested
                ? 'flex items-center gap-1.5 text-primary'
                : 'flex items-center gap-1.5 text-muted'
            }
          >
            <span
              className={
                otpRequested
                  ? 'grid size-5 place-items-center rounded-full bg-primary text-white'
                  : 'grid size-5 place-items-center rounded-full border border-border bg-white'
              }
            >
              ۲
            </span>{' '}
            کد تأیید
          </span>
        </div>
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
          className="text-left tabular-nums"
          autoComplete="username"
          readOnly={otpRequested}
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
      {otpRequested && (
        <Field label="کد پیامک‌شده" htmlFor="auth-otp" required error={codeError || undefined}>
          <Input
            id="auth-otp"
            dir="ltr"
            inputMode="numeric"
            autoComplete="one-time-code"
            className="text-center text-xl font-black tracking-[0.4em] tabular-nums"
            maxLength={6}
            value={code}
            onChange={(event) => {
              setCode(normalizeDigits(event.target.value).replace(/\D/g, '').slice(0, 6));
              setCodeError('');
            }}
          />
        </Field>
      )}
      <Checkbox
        checked={rememberMe}
        onChange={(event) => setRememberMe(event.target.checked)}
        label="در این دستگاه به خاطر بسپار (۷ روز)"
      />
      <Button className="w-full rounded-xl" size="lg" type="submit" disabled={busy} loading={busy}>
        {busy ? 'لطفاً صبر کنید…' : otpRequested ? 'تأیید کد و ادامه' : 'دریافت کد تأیید'}
        {!busy && <ArrowLeft className="size-5" aria-hidden />}
      </Button>
      {otpRequested && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-4 text-sm">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              setOtpRequested(false);
              setCode('');
              setCodeError('');
              setError(undefined);
            }}
          >
            اصلاح شماره
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy || cooldown > 0}
            onClick={async () => {
              setError(undefined);
              setBusy(true);
              try {
                const response = await requestParentOtp(
                  form.getValues('phoneNumber'),
                  audience === 'driver' ? 'DRIVER' : 'PARENT',
                );
                setCooldown(response.data.cooldownSeconds);
                setCode('');
              } catch (caught) {
                setError(caught);
              } finally {
                setBusy(false);
              }
            }}
          >
            <RefreshCw className="size-4" aria-hidden />
            {cooldown > 0 ? `ارسال دوباره تا ${cooldown} ثانیه` : 'ارسال دوباره کد'}
          </Button>
        </div>
      )}
    </form>
  );
}
