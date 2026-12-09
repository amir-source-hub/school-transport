'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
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
import { getApiErrorFeedback } from '@/lib/api-error-feedback';
import { requestParentOtp, verifyParentOtp } from './auth-api';
import { setAuthSession } from './auth-session';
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
  const [otpRequested, setOtpRequested] = useState(false);
  const [busy, setBusy] = useState(false);
  const form = useForm<ParentCredentials>({
    resolver: zodResolver(parentCredentialsSchema),
    defaultValues: { phoneNumber: '09' },
  });
  const submit = form.handleSubmit(async ({ phoneNumber }) => {
    setError(undefined);
    setBusy(true);
    try {
      const role = audience === 'driver' ? 'DRIVER' : 'PARENT';
      if (!otpRequested) {
        await requestParentOtp(phoneNumber, role);
        setOtpRequested(true);
        return;
      }
      if (!/^\d{6}$/.test(code)) {
        setError(new Error('کد تأیید باید ۶ رقم باشد.'));
        return;
      }
      const response = await verifyParentOtp(phoneNumber, code, rememberMe, role);
      if (response.data.user === null) {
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
      <Alert
        tone="info"
        title={audience === 'driver' ? 'ورود و ثبت‌نام راننده' : 'ورود و ثبت‌نام خانواده'}
      >
        شماره همراه خود را وارد کنید؛ کد تأیید برای ورود یا ادامهٔ ثبت‌نام پیامک می‌شود.
      </Alert>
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
        <Field label="کد پیامک‌شده" htmlFor="auth-otp" required>
          <Input
            id="auth-otp"
            dir="ltr"
            inputMode="numeric"
            autoComplete="one-time-code"
            className="text-left tabular-nums"
            maxLength={6}
            value={code}
            onChange={(event) =>
              setCode(normalizeDigits(event.target.value).replace(/\D/g, '').slice(0, 6))
            }
          />
        </Field>
      )}
      <Checkbox
        checked={rememberMe}
        onChange={(event) => setRememberMe(event.target.checked)}
        label="در این دستگاه به خاطر بسپار (۷ روز)"
      />
      <Button className="w-full rounded-xl" size="lg" type="submit" disabled={busy}>
        {busy ? 'در حال بررسی…' : otpRequested ? 'تأیید کد و ادامه' : 'دریافت کد تأیید'}
      </Button>
      {otpRequested && (
        <div className="flex gap-3">
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setOtpRequested(false);
              setCode('');
              setError(undefined);
            }}
          >
            اصلاح شماره
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={async () => {
              setError(undefined);
              setBusy(true);
              try {
                await requestParentOtp(
                  form.getValues('phoneNumber'),
                  audience === 'driver' ? 'DRIVER' : 'PARENT',
                );
              } catch (caught) {
                setError(caught);
              } finally {
                setBusy(false);
              }
            }}
          >
            ارسال دوباره
          </Button>
        </div>
      )}
    </form>
  );
}
