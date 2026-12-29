import { ArrowDown, ArrowLeft, Download, FileCheck2, FileText, ShieldCheck } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { PageContainer } from '@/components/common/page-container';
import { metadataFor } from '@/lib/route-metadata';
import contractText from './contract-text.json';

export const metadata = metadataFor('/terms');

const [registration, terms] = contractText;

const downloads = [
  {
    title: 'فرم قرارداد و ثبت‌نام سرویس',
    detail: 'صفحه اول · سال تحصیلی ۱۴۰۵–۱۴۰۶',
    href: '/documents/student-service-registration-1405-1406.pdf',
  },
  {
    title: 'مفاد و تعهدات قرارداد',
    detail: 'صفحات دوم و سوم · سال تحصیلی ۱۴۰۵–۱۴۰۶',
    href: '/documents/student-service-terms-1405-1406.pdf',
  },
];

function DownloadCard({ title, detail, href }: (typeof downloads)[number]) {
  return (
    <a
      href={href}
      download
      type="application/pdf"
      className="group flex items-center gap-4 rounded-2xl border border-border/70 bg-white p-5 shadow-sm transition hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-[var(--shadow-raised)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
    >
      <span className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
        <FileText aria-hidden="true" className="size-6" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-bold text-foreground">{title}</span>
        <span className="mt-1 block text-sm text-muted">{detail} · PDF</span>
      </span>
      <Download
        aria-hidden="true"
        className="size-5 shrink-0 text-primary transition group-hover:-translate-y-0.5"
      />
    </a>
  );
}

function ClauseList({ items, start = 1 }: { items: string[]; start?: number }) {
  return (
    <ol className="space-y-3">
      {items.map((item, index) => (
        <li
          key={`${start + index}-${item.slice(0, 20)}`}
          className="flex items-start gap-4 rounded-xl border border-border/50 bg-white p-4 sm:p-5"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-sm font-bold text-primary">
            {(start + index).toLocaleString('fa-IR')}
          </span>
          <p className="pt-0.5 text-sm leading-8 text-foreground/85 sm:text-base">{item}</p>
        </li>
      ))}
    </ol>
  );
}

function SectionHeading({
  id,
  eyebrow,
  title,
  description,
}: {
  id: string;
  eyebrow: string;
  title: string;
  description?: string;
}) {
  return (
    <div id={id} className="mb-6 scroll-mt-24">
      <p className="text-sm font-bold text-primary">{eyebrow}</p>
      <h2 className="mt-2 text-2xl font-black text-foreground sm:text-3xl">{title}</h2>
      {description && (
        <p className="mt-3 max-w-3xl text-sm leading-7 text-muted sm:text-base">{description}</p>
      )}
    </div>
  );
}

export default function TermsPage() {
  return (
    <>
      <section className="relative overflow-hidden surface-dark pb-20 pt-32 sm:pt-36">
        <div className="absolute inset-0" aria-hidden="true">
          <Image
            src="/images/safety-driver-inspecting-school-van.webp"
            alt=""
            fill
            className="object-cover object-center"
            priority
            sizes="100vw"
          />
          <div className="absolute inset-0 bg-gradient-to-l from-navy/90 via-navy/80 to-navy/70" />
        </div>
        <PageContainer className="relative z-10">
          <div className="max-w-3xl">
            <p className="flex items-center gap-2 text-sm font-bold text-sun">
              <ShieldCheck aria-hidden="true" className="size-5" />
              اسناد و تعهدات سرویس مدرسه
            </p>
            <h1 className="mt-4 text-3xl font-black leading-tight text-white sm:text-5xl">
              قوانین و مقررات
            </h1>
            <p className="mt-5 max-w-2xl text-base leading-8 text-white/80 sm:text-lg">
              متن فرم ثبت‌نام و مفاد قرارداد سرویس دانش‌آموزان برای سال تحصیلی ۱۴۰۵–۱۴۰۶ را اینجا
              بخوانید و نسخه PDF هر بخش را دریافت کنید.
            </p>
            <a
              href="#contract-documents"
              className="mt-7 inline-flex min-h-11 items-center gap-2 rounded-full bg-sun px-5 py-2.5 font-bold text-navy transition hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              دریافت فایل‌های قرارداد
              <ArrowDown aria-hidden="true" className="size-4" />
            </a>
          </div>
        </PageContainer>
      </section>

      <section className="surface-paper py-12 sm:py-16">
        <PageContainer>
          <div
            id="contract-documents"
            className="scroll-mt-24 rounded-[var(--radius-card)] border border-border/70 bg-surface-paper p-6 shadow-[var(--shadow-raised)] sm:p-8"
          >
            <div className="flex items-start gap-4">
              <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-primary-soft text-primary">
                <FileCheck2 aria-hidden="true" className="size-6" />
              </span>
              <div>
                <h2 className="text-xl font-black sm:text-2xl">نسخه‌های PDF قرارداد</h2>
                <p className="mt-2 text-sm leading-7 text-muted">
                  این فایل‌ها از دو سند اصلی قرارداد تهیه شده‌اند و برای مطالعه و نگهداری قابل
                  دانلود هستند.
                </p>
              </div>
            </div>
            <div className="mt-6 grid gap-4 lg:grid-cols-2">
              {downloads.map((file) => (
                <DownloadCard key={file.href} {...file} />
              ))}
            </div>
          </div>

          <nav aria-label="بخش‌های قرارداد" className="mt-8 flex flex-wrap gap-2">
            {[
              ['ثبت‌نام و پرداخت', '#registration'],
              ['مفاد قرارداد', '#general-terms'],
              ['وظایف دانش‌آموز', '#student-duties'],
              ['وظایف راننده', '#driver-duties'],
            ].map(([label, href]) => (
              <a
                key={href}
                href={href}
                className="inline-flex min-h-11 items-center rounded-full border border-border bg-white px-4 text-sm font-bold text-foreground transition hover:border-primary hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              >
                {label}
              </a>
            ))}
          </nav>

          <article className="mt-14 max-w-5xl space-y-16">
            <section aria-labelledby="registration-heading">
              <SectionHeading
                id="registration"
                eyebrow="صفحه اول قرارداد"
                title="ثبت‌نام و شیوه پرداخت"
              />
              <h3 id="registration-heading" className="sr-only">
                ثبت‌نام و شیوه پرداخت
              </h3>
              <div className="space-y-4 rounded-[var(--radius-card)] border border-border/70 bg-white p-5 shadow-sm sm:p-7">
                <p className="text-sm font-bold text-primary">{registration[1]}</p>
                <p className="text-sm leading-8 text-foreground/85 sm:text-base">
                  {registration[2]}
                </p>
                <h3 className="pt-2 text-lg font-black">{registration[3]}</h3>
                {registration.slice(4, 7).map((text) => (
                  <p
                    key={text.slice(0, 25)}
                    className="border-r-2 border-primary/30 pr-4 text-sm leading-8 text-foreground/85 sm:text-base"
                  >
                    {text}
                  </p>
                ))}
                <h3 className="pt-2 text-lg font-black">{registration[7]}</h3>
                <ClauseList items={registration.slice(8, 11)} />
                <div className="rounded-xl bg-primary-soft p-4 text-sm leading-8 text-muted">
                  <p>{registration[11]}</p>
                  <p>{registration[12]}</p>
                </div>
              </div>
            </section>

            <section aria-labelledby="general-heading">
              <SectionHeading
                id="general-terms"
                eyebrow="صفحات دوم و سوم قرارداد"
                title="مفاد قرارداد و تعهدات طرفین"
              />
              <h3 id="general-heading" className="sr-only">
                مفاد قرارداد و تعهدات طرفین
              </h3>
              <p className="mb-5 rounded-2xl border border-border/70 bg-white p-5 text-sm leading-8 text-foreground/85 sm:text-base">
                {terms[1]}
              </p>
              <ClauseList items={terms.slice(3, 28)} />
            </section>

            <section aria-labelledby="student-heading">
              <SectionHeading
                id="student-duties"
                eyebrow="رفتار در سرویس"
                title="وظایف دانش‌آموزان"
              />
              <h3 id="student-heading" className="sr-only">
                وظایف دانش‌آموزان
              </h3>
              <ClauseList items={terms.slice(29, 36)} />
            </section>

            <section aria-labelledby="driver-heading">
              <SectionHeading
                id="driver-duties"
                eyebrow="خدمات و مسئولیت‌ها"
                title="وظایف رانندگان سرویس"
              />
              <h3 id="driver-heading" className="sr-only">
                وظایف رانندگان سرویس
              </h3>
              <ClauseList items={terms.slice(37)} />
            </section>
          </article>

          <div className="mt-16 flex flex-col gap-4 rounded-[var(--radius-card)] bg-navy p-6 text-white sm:flex-row sm:items-center sm:justify-between sm:p-8">
            <div>
              <h2 className="text-xl font-black">پرسشی درباره قرارداد دارید؟</h2>
              <p className="mt-2 text-sm leading-7 text-white/70">
                برای بررسی شرایط مربوط به ثبت‌نام خودتان با پشتیبانی تماس بگیرید.
              </p>
            </div>
            <Link
              href="/contact"
              className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-full bg-sun px-6 font-bold text-navy transition hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              تماس با ما <ArrowLeft aria-hidden="true" className="size-4" />
            </Link>
          </div>
        </PageContainer>
      </section>
    </>
  );
}
