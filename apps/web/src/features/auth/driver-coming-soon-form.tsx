'use client';
import { StudentPortalLoginForm } from './student-portal-login-form';

export function DriverComingSoonForm({
  onStepChange,
}: {
  onStepChange?: (step: 'phone' | 'code') => void;
}) {
  return (
    <StudentPortalLoginForm
      enrollmentPath="/onboarding/driver-enrollment"
      audience="driver"
      onStepChange={onStepChange}
    />
  );
}
