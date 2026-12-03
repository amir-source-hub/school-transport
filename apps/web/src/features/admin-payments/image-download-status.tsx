'use client';

import { useSyncExternalStore } from 'react';
import { imageDownloadManager } from './image-download-manager';

export function ImageDownloadStatus() {
  const state = useSyncExternalStore(
    imageDownloadManager.subscribe,
    imageDownloadManager.getSnapshot,
    imageDownloadManager.getSnapshot,
  );
  if (state.status === 'idle') return null;
  const percent = state.total
    ? Math.min(100, Math.round((state.loaded / state.total) * 100))
    : null;
  const megabytes = (bytes: number) =>
    (bytes / 1024 / 1024).toLocaleString('fa-IR', { maximumFractionDigits: 1 });
  const elapsed = state.startedAt ? Math.max(1, (Date.now() - state.startedAt) / 1000) : 0;
  const secondsLeft =
    state.total && state.loaded > 0
      ? Math.ceil((state.total - state.loaded) / (state.loaded / elapsed))
      : null;
  const label =
    state.kind === 'photos'
      ? 'عکس‌های دانش‌آموزان'
      : state.kind === 'receipts'
        ? 'تصاویر رسیدها'
        : 'مدارک رانندگان';
  return (
    <aside
      dir="rtl"
      className="fixed bottom-4 left-4 right-4 z-50 max-w-sm rounded-2xl border border-primary/20 bg-white p-5 shadow-2xl sm:right-auto"
      role="status"
      aria-live="polite"
    >
      <p className="font-black text-foreground">دریافت {label}</p>
      {state.status === 'downloading' ? (
        <>
          <div
            role="progressbar"
            aria-label="پیشرفت دریافت"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            className="mt-3 h-2 overflow-hidden rounded-full bg-surface-muted"
          >
            <div
              className={`h-full bg-primary ${percent == null ? 'w-1/3 animate-pulse' : ''}`}
              style={percent == null ? undefined : { width: `${percent}%` }}
            />
          </div>
          <p className="mt-3 text-sm font-bold text-foreground">
            {megabytes(state.loaded)} {state.total ? `از ${megabytes(state.total)}` : ''} مگابایت
            دریافت شد {percent == null ? '' : `· ${percent.toLocaleString('fa-IR')}٪`}
          </p>
          <p className="mt-1 text-xs text-muted">
            {secondsLeft == null
              ? 'در حال محاسبه زمان باقی‌مانده…'
              : `حدود ${secondsLeft.toLocaleString('fa-IR')} ثانیه باقی‌مانده`}
          </p>
          <button
            type="button"
            className="mt-3 min-h-11 rounded-lg border border-border px-4 text-sm font-bold"
            onClick={imageDownloadManager.cancel}
          >
            لغو دریافت
          </button>
        </>
      ) : (
        <>
          <p className="mt-2 text-sm">
            {state.status === 'complete'
              ? 'فایل آماده شد و به مرورگر تحویل داده شد.'
              : state.status === 'cancelled'
                ? 'دریافت لغو شد.'
                : state.error}
          </p>
          <button
            type="button"
            className="mt-3 min-h-11 rounded-lg border border-border px-4 text-sm font-bold"
            onClick={imageDownloadManager.dismiss}
          >
            بستن
          </button>
        </>
      )}
    </aside>
  );
}
