'use client';

import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { RouteLoading } from '@/components/feedback/route-loading';
import { apiRequest } from '@/lib/api-client';
import { PortalRoleSelector } from './portal-role-selector';
import { StudentPortalLoginForm } from './student-portal-login-form';
import { ManagerPortalLoginForm } from './manager-portal-login-form';
import { DriverComingSoonForm } from './driver-coming-soon-form';
import { EnrollmentTutorialVideo } from './enrollment-tutorial-video';
import { PORTAL_PATH_BY_ROLE, type UiRoleIdentifier } from './auth-api';

export function PortalLoginGateway() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const next = searchParams.get('next');
  const [checked, setChecked] = useState(false);
  const [codeStep, setCodeStep] = useState(false);
  const [role, setRole] = useState<UiRoleIdentifier>(
    next && next.startsWith('/manager') ? 'SCHOOL_MANAGER' : 'STUDENT_PORTAL',
  );

  useEffect(() => {
    let active = true;
    apiRequest<{ user: { role: 'PARENT' | 'ADMIN' | 'SCHOOL_MANAGER' | 'DRIVER' } }>('/auth/me', {
      cache: 'no-store',
      redirectOnAuthFailure: false,
    })
      .then(({ data }) => {
        if (!active) return;
        router.replace(PORTAL_PATH_BY_ROLE[data.user.role]);
      })
      .catch(() => {
        if (active) setChecked(true);
      });
    return () => {
      active = false;
    };
  }, [router]);

  if (!checked) return <RouteLoading compact />;

  return (
    <div className="space-y-6">
      {!codeStep && <PortalRoleSelector selected={role} onSelect={setRole} />}

      {!codeStep && <EnrollmentTutorialVideo role={role} />}

      <div key={role} className="mt-6">
        {role === 'STUDENT_PORTAL' && (
          <StudentPortalLoginForm
            nextPath={next ?? undefined}
            onStepChange={(step) => setCodeStep(step === 'code')}
          />
        )}
        {role === 'SCHOOL_MANAGER' && <ManagerPortalLoginForm nextPath={next ?? undefined} />}
        {role === 'DRIVER_PORTAL' && (
          <DriverComingSoonForm onStepChange={(step) => setCodeStep(step === 'code')} />
        )}
      </div>
    </div>
  );
}
