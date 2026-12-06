import { forwardRef, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import {
  paymentTransactions,
  paymentScheduleItems,
  paymentPlans,
  registrationPrices,
  serviceRegistrations,
  students,
  users,
  parents,
  transportServiceRuns,
  transportServiceRunStudents,
  drivers,
  vehicles,
  transportDocuments,
  paymentSettings,
  contracts,
  studentPhotoUploads,
  offlinePaymentDestinations,
  offlinePaymentSubmissions,
} from '../../database/schemas';
import { eq, and, count, ilike, inArray, desc, max, ne, or, sql, isNotNull, lt, gt } from 'drizzle-orm';
import { AppError, NotFoundError, ConflictError, ValidationError } from '../../common/errors';
import { generateId } from '../../common/utils';
import { assertGatewayVerification, PAYMENT_GATEWAY, PaymentGateway } from './payment-gateway';
import { InAppNotificationService } from '../../infrastructure/notifications/in-app-notification.service';
import { createHash } from 'node:crypto';
import { AUDIT_PORT, AuditPort } from '../../common/audit.port';
import { ConfigService } from '../../config/config.service';
import { getObjectAfterWrite, S3_CLIENT, S3Storage } from '../../infrastructure/s3/s3-storage.port';
import { processReceiptImage } from './receipt-image-processor';
import { buildOfflineContractSnapshot, type OfflineContractEnrollmentData } from '../../common/offline-contract-snapshot';
import { zipStream } from '../../common/zip-stream';
import { calculateOnlineFee } from './online-fee';

const onlinePaymentResult = {
  id: paymentTransactions.id,
  paymentPlanId: paymentTransactions.paymentPlanId,
  paymentScheduleItemId: paymentTransactions.paymentScheduleItemId,
  amount: paymentTransactions.amount,
  gatewayFeeAmount: paymentTransactions.gatewayFeeAmount,
  paymentMethod: paymentTransactions.paymentMethod,
  transactionStatus: paymentTransactions.transactionStatus,
  requestedAt: paymentTransactions.requestedAt,
};

export const ADMIN_PAYMENT_PLAN_LIST_LIMIT = 1_000;
export const FAMILY_PAYMENT_PLAN_LIST_LIMIT = 100;
export const PAYMENT_TRANSACTION_HISTORY_LIMIT = 500;

@Injectable()
export class PaymentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentsService.name);
  private reconciliationTimer?: ReturnType<typeof setInterval>;
  private reconciliationRunning = false;
  constructor(
    @Inject(forwardRef(() => DatabaseService)) private readonly db: DatabaseService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Inject(forwardRef(() => InAppNotificationService))
    private readonly notifications: InAppNotificationService,
    @Optional() @Inject(AUDIT_PORT) private readonly audit?: AuditPort,
    @Optional()
    @Inject(forwardRef(() => ConfigService))
    private readonly config?: ConfigService,
    @Optional() @Inject(S3_CLIENT) private readonly storage?: S3Storage,
  ) {}

  onModuleInit() {
    if (this.config?.serviceRole !== 'worker' || this.gateway.enabled === false) return;
    this.reconciliationTimer = setInterval(() => void this.reconcilePendingOnlinePayments(), 5 * 60_000);
    this.reconciliationTimer.unref();
    setTimeout(() => void this.reconcilePendingOnlinePayments(), 30_000).unref();
  }

  onModuleDestroy() {
    if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
  }

  async reconcilePendingOnlinePayments() {
    if (this.reconciliationRunning || this.gateway.enabled === false) return;
    this.reconciliationRunning = true;
    try {
      const now = Date.now();
      await this.db.db.update(paymentTransactions).set({
        transactionStatus: 'FAILED', failureCode: 'CHECKOUT_SETUP_EXPIRED', updatedAt: new Date(),
      }).where(and(eq(paymentTransactions.paymentMethod, 'ONLINE_GATEWAY'),
        inArray(paymentTransactions.transactionStatus, ['CREATED', 'REQUESTING']),
        lt(paymentTransactions.updatedAt, new Date(now - 10 * 60_000))));
      const pending = await this.db.db.select({ id: paymentTransactions.id, authority: paymentTransactions.gatewayAuthority })
        .from(paymentTransactions)
        .where(and(eq(paymentTransactions.paymentMethod, 'ONLINE_GATEWAY'),
          eq(paymentTransactions.transactionStatus, 'PENDING'),
          isNotNull(paymentTransactions.gatewayAuthority),
          lt(paymentTransactions.updatedAt, new Date(now - 5 * 60_000)),
          gt(paymentTransactions.requestedAt, new Date(now - 7 * 24 * 60 * 60_000))))
        .orderBy(paymentTransactions.updatedAt).limit(25);
      for (const transaction of pending) {
        try {
          const [current] = await this.db.db.select({ amount: paymentTransactions.amount, requestedAt: paymentTransactions.requestedAt })
            .from(paymentTransactions).where(eq(paymentTransactions.id, transaction.id)).limit(1);
          const verification = await this.gateway.verify({ authority: transaction.authority!, amount: current.amount });
          if (verification.verified) await this.verifyOnlinePayment(transaction.id, undefined, transaction.authority!);
          else if (verification.resultCode === 202 && verification.paymentStatus !== -1) {
            await this.db.db.update(paymentTransactions).set({ transactionStatus: 'FAILED', failureCode: verification.paymentStatus === 3 ? 'CHECKOUT_CANCELLED' : 'CHECKOUT_EXPIRED', updatedAt: new Date() })
              .where(and(eq(paymentTransactions.id, transaction.id), eq(paymentTransactions.transactionStatus, 'PENDING')));
          }
        } catch (error) {
          if (!(error instanceof ValidationError)) this.logger.warn(`Online payment reconciliation deferred for ${transaction.id}.`);
        } finally {
          await this.db.db.update(paymentTransactions).set({ updatedAt: new Date() })
            .where(and(eq(paymentTransactions.id, transaction.id), eq(paymentTransactions.transactionStatus, 'PENDING')));
        }
      }
    } catch {
      this.logger.warn('Online payment reconciliation cycle failed.');
    } finally {
      this.reconciliationRunning = false;
    }
  }

  async getPrepaymentSettings() {
    const [settings] = await this.db.db.select().from(paymentSettings).where(eq(paymentSettings.id, 1)).limit(1);
    if (!settings) throw new AppError('PAYMENT_SETTINGS_UNAVAILABLE', 'Payment settings are not initialized.', 503);
    return settings;
  }

  async getPaymentMode(): Promise<'ONLINE' | 'OFFLINE'> {
    const settings = await this.getPrepaymentSettings();
    return settings.paymentMode as 'ONLINE' | 'OFFLINE';
  }

  async configurePaymentMode(adminId: string, mode: 'ONLINE' | 'OFFLINE', expectedVersion: number) {
    if (mode === 'ONLINE' && this.gateway.enabled === false) {
      throw new AppError('PAYMENT_GATEWAY_UNAVAILABLE', 'Online gateway is not configured.', 503);
    }
    return this.db.db.transaction(async (txn) => {
      const [current] = await txn.select().from(paymentSettings).where(eq(paymentSettings.id, 1)).for('update');
      if (!current || current.version !== expectedVersion) {
        throw new ConflictError('STALE_PAYMENT_SETTINGS', 'Payment settings changed. Refresh the page.');
      }
      if (current.paymentMode === mode) return current;
      const [updated] = await txn.update(paymentSettings).set({
        paymentMode: mode,
        version: current.version + 1,
        updatedByAdminId: adminId,
        updatedAt: new Date(),
      }).where(eq(paymentSettings.id, 1)).returning();
      await this.audit?.recordInTransaction(txn, {
        actorType: 'ADMIN', actorId: adminId, action: 'PAYMENT_MODE_CHANGED',
        entityType: 'PAYMENT_SETTINGS',
        previousValues: { mode: current.paymentMode }, newValues: { mode },
      });
      return updated;
    });
  }

  async exportStudentImages(kind: 'photos' | 'receipts' | 'driver-documents') {
    if (!this.storage) throw new AppError('STORAGE_UNAVAILABLE', 'Object storage is not configured.', 503);
    const safe = (value: string) => Array.from(value, (character) =>
      character.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(character) ? '_' : character).join('').trim();
    if (kind === 'driver-documents') {
      const rows = await this.db.db.select({
        id: transportDocuments.id, documentType: transportDocuments.documentType,
        pageNumber: transportDocuments.pageNumber, objectKey: transportDocuments.objectKey,
        mimeType: transportDocuments.mimeType, driverId: drivers.id,
        firstName: drivers.firstName, lastName: drivers.lastName,
      }).from(transportDocuments)
        .leftJoin(vehicles, eq(vehicles.id, transportDocuments.vehicleId))
        .innerJoin(drivers, sql`${drivers.id} = coalesce(${transportDocuments.driverId}, ${vehicles.driverId})`);
      return zipStream(rows.map((row) => ({
        name: `${safe(`${row.firstName} ${row.lastName}`)}-${row.driverId}/${safe(row.documentType)}-page-${row.pageNumber}-${row.id}.${row.mimeType === 'image/jpeg' ? 'jpg' : row.mimeType === 'image/png' ? 'png' : row.mimeType === 'application/pdf' ? 'pdf' : 'bin'}`,
        read: () => this.storage!.getObject(row.objectKey, 10 * 1024 * 1024),
      })));
    }
    if (kind === 'photos') {
      const rows = await this.db.db.select({
        studentId: students.id, firstName: students.firstName, lastName: students.lastName,
        uploadId: studentPhotoUploads.id, rawKey: studentPhotoUploads.rawKey,
        canonicalKey: studentPhotoUploads.canonicalKey, actualMime: studentPhotoUploads.actualMime,
      }).from(studentPhotoUploads).innerJoin(students, eq(students.id, studentPhotoUploads.studentId))
        .where(isNotNull(studentPhotoUploads.actualSize));
      const entries = rows.flatMap((row) => {
        const key = row.canonicalKey ?? row.rawKey;
        if (!key) return [];
        const folder = `${safe(`${row.firstName} ${row.lastName}`)}-${row.studentId}`;
        const extension = row.canonicalKey || row.actualMime === 'image/jpeg' ? 'jpg' : row.actualMime === 'image/png' ? 'png' : 'bin';
        return [{ name: `${folder}/student-photo-${row.uploadId}.${extension}`,
          read: () => this.storage!.getObject(key, 10 * 1024 * 1024) }];
      });
      return zipStream(entries);
    }
    const rows = await this.db.db.select({
      studentId: students.id, firstName: students.firstName, lastName: students.lastName,
      submissionId: offlinePaymentSubmissions.id, key: offlinePaymentSubmissions.receiptObjectKey,
      mime: offlinePaymentSubmissions.receiptMime,
    }).from(offlinePaymentSubmissions)
      .innerJoin(paymentPlans, eq(paymentPlans.id, offlinePaymentSubmissions.paymentPlanId))
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(serviceRegistrations, eq(serviceRegistrations.id, registrationPrices.registrationId))
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId));
    const entries = rows.flatMap((row) => row.key ? [{
      name: `${safe(`${row.firstName} ${row.lastName}`)}-${row.studentId}/payment-receipt-${row.submissionId}.${row.mime === 'image/jpeg' ? 'jpg' : row.mime === 'image/png' ? 'png' : 'bin'}`,
      read: () => this.storage!.getObject(row.key!, 10 * 1024 * 1024),
    }] : []);
    return zipStream(entries);
  }

  async configureDefaultPrepayment(adminId: string, amount: number, expectedVersion: number) {
    if (!Number.isInteger(amount) || amount <= 0 || amount > 2_147_483_640) {
      throw new ValidationError('Prepayment must be a positive whole rial amount.');
    }
    return this.db.db.transaction(async (txn) => {
      const [current] = await txn.select().from(paymentSettings).where(eq(paymentSettings.id, 1)).for('update');
      if (!current || current.version !== expectedVersion) {
        throw new ConflictError('STALE_PAYMENT_SETTINGS', 'Payment settings changed. Refresh the page.');
      }
      const [updated] = await txn.update(paymentSettings).set({
        defaultPrepaymentAmount: amount,
        version: current.version + 1,
        updatedByAdminId: adminId,
        updatedAt: new Date(),
      }).where(eq(paymentSettings.id, 1)).returning();
      await this.audit?.recordInTransaction(txn, {
        actorType: 'ADMIN', actorId: adminId, action: 'DEFAULT_PREPAYMENT_UPDATED',
        entityType: 'PAYMENT_SETTINGS',
        previousValues: { amount: current.defaultPrepaymentAmount },
        newValues: { amount },
      });
      return updated;
    });
  }

  async configureStudentPrepayment(adminId: string, planId: string, amount: number) {
    if (!Number.isInteger(amount) || amount <= 0 || amount > 2_147_483_640) {
      throw new ValidationError('Prepayment must be a positive whole rial amount.');
    }
    return this.db.db.transaction(async (txn) => {
      const [plan] = await txn.select().from(paymentPlans).where(eq(paymentPlans.id, planId)).for('update');
      if (!plan) throw new NotFoundError('Payment plan', planId);
      const [price] = await txn.select().from(registrationPrices).where(eq(registrationPrices.id, plan.registrationPriceId)).for('update');
      const [registration] = price
        ? await txn.select({ academicYear: serviceRegistrations.academicYear }).from(serviceRegistrations).where(eq(serviceRegistrations.id, price.registrationId)).limit(1)
        : [];
      const [contract] = await txn.select().from(contracts).where(eq(contracts.paymentPlanId, planId)).for('update').limit(1);
      const items = await txn.select().from(paymentScheduleItems).where(eq(paymentScheduleItems.paymentPlanId, planId)).for('update');
      const prepayment = items.find((item) => item.itemType === 'PREPAYMENT');
      if (!price || !registration || !contract || contract.contractStatus !== 'GENERATED' || !contract.contractDataSnapshot ||
          !prepayment || prepayment.itemStatus !== 'PENDING' || items.some((item) => item.itemType === 'INSTALLMENT') ||
          plan.planStatus !== 'PENDING' || price.priceStatus !== 'ACCEPTED') {
        throw new ConflictError('PREPAYMENT_LOCKED', 'The contract or payment has already progressed.');
      }
      const [paymentHistory, receiptHistory] = await Promise.all([
        txn.select({ id: paymentTransactions.id }).from(paymentTransactions).where(eq(paymentTransactions.paymentScheduleItemId, prepayment.id)).limit(1),
        txn.select({ id: offlinePaymentSubmissions.id }).from(offlinePaymentSubmissions).where(eq(offlinePaymentSubmissions.paymentScheduleItemId, prepayment.id)).limit(1),
      ]);
      if (paymentHistory.length || receiptHistory.length) {
        throw new ConflictError('PREPAYMENT_HAS_HISTORY', 'A payment attempt or receipt already exists.');
      }
      const snapshot = JSON.parse(contract.contractDataSnapshot) as { enrollment?: OfflineContractEnrollmentData & { guardian: { phoneNumber: string }; school: OfflineContractEnrollmentData['school'] & { name?: string } } };
      if (!snapshot.enrollment?.school?.name) throw new ValidationError('Contract enrollment snapshot is incomplete.');
      const newPriceId = generateId();
      const now = new Date();
      await txn.update(registrationPrices).set({ priceStatus: 'REPLACED', replacedByPriceId: newPriceId, updatedAt: now }).where(eq(registrationPrices.id, price.id));
      await txn.insert(registrationPrices).values({
        id: newPriceId, registrationId: price.registrationId, versionNumber: price.versionNumber + 1,
        totalAmount: amount, prepaymentAmount: amount, installmentCount: price.installmentCount,
        fullPaymentAllowed: price.fullPaymentAllowed, installmentPaymentAllowed: price.installmentPaymentAllowed,
        priceStatus: 'ACCEPTED', setByAdminId: adminId,
      });
      await txn.update(paymentPlans).set({ registrationPriceId: newPriceId, totalAmount: amount, prepaymentAmount: amount, remainingInstallmentAmount: 0, updatedAt: now }).where(eq(paymentPlans.id, planId));
      await txn.update(paymentScheduleItems).set({ amount, updatedAt: now }).where(eq(paymentScheduleItems.id, prepayment.id));
      const regenerated = buildOfflineContractSnapshot(
        snapshot.enrollment,
        snapshot.enrollment.guardian.phoneNumber ?? '',
        snapshot.enrollment.school.name,
        now,
        snapshot.enrollment.student.id,
        registration.academicYear,
        amount,
      );
      await txn.update(contracts).set({ registrationPriceId: newPriceId, contractDataSnapshot: JSON.stringify(regenerated), generatedAt: now, updatedAt: now }).where(eq(contracts.id, contract.id));
      await this.audit?.recordInTransaction(txn, {
        actorType: 'ADMIN', actorId: adminId, action: 'STUDENT_PREPAYMENT_UPDATED', entityType: 'PAYMENT_PLAN', entityId: planId,
        previousValues: { amount: plan.prepaymentAmount, priceId: price.id }, newValues: { amount, priceId: newPriceId },
      });
      return { amount, planId };
    });
  }

  async getActiveOfflineDestination(includeInactive = false) {
    const [destination] = await this.db.db
      .select()
      .from(offlinePaymentDestinations)
      .where(eq(offlinePaymentDestinations.isActive, true))
      .orderBy(desc(offlinePaymentDestinations.version))
      .limit(1);
    if (!destination && !includeInactive) {
      throw new AppError(
        'OFFLINE_DESTINATION_UNAVAILABLE',
        'Offline payment details are not configured.',
        503,
      );
    }
    return destination ?? null;
  }

  async configureOfflineDestination(
    adminId: string,
    input: {
      expectedVersion?: number;
      accountOwner: string;
      bankName: string;
      cardNumber: string;
      iban?: string;
      accountNumber?: string;
      instructions: string;
      confirmed: boolean;
    },
  ) {
    if (!input.confirmed) throw new ValidationError('Confirmation is required.');
    if (!/^\d{16}$/.test(input.cardNumber) || (input.iban && !/^IR\d{24}$/i.test(input.iban))) {
      throw new ValidationError('Card number or IBAN is invalid.');
    }
    return this.db.db.transaction(async (txn) => {
      const [current] = await txn
        .select()
        .from(offlinePaymentDestinations)
        .where(eq(offlinePaymentDestinations.isActive, true))
        .for('update')
        .limit(1);
      if (current && input.expectedVersion !== current.version) {
        throw new ConflictError(
          'STALE_PAYMENT_DESTINATION',
          'Payment destination changed. Refresh and confirm again.',
        );
      }
      if (!current && input.expectedVersion !== undefined) {
        throw new ConflictError(
          'STALE_PAYMENT_DESTINATION',
          'Payment destination changed. Refresh and confirm again.',
        );
      }
      const [{ value: highest }] = await txn
        .select({ value: max(offlinePaymentDestinations.version) })
        .from(offlinePaymentDestinations);
      if (current) {
        await txn
          .update(offlinePaymentDestinations)
          .set({ isActive: false, updatedAt: new Date() })
          .where(eq(offlinePaymentDestinations.id, current.id));
      }
      const [created] = await txn
        .insert(offlinePaymentDestinations)
        .values({
          id: generateId(),
          version: Number(highest ?? 0) + 1,
          accountOwner: input.accountOwner.trim(),
          bankName: input.bankName.trim(),
          cardNumber: input.cardNumber,
          iban: input.iban?.toUpperCase() ?? null,
          accountNumber: input.accountNumber?.trim() ?? null,
          instructions: input.instructions.trim(),
          createdByAdminId: adminId,
        })
        .returning();
      await this.audit?.recordInTransaction(txn, {
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'OFFLINE_DESTINATION_UPDATED',
        entityType: 'OFFLINE_PAYMENT_DESTINATION',
        entityId: created.id,
        previousValues: current ? { id: current.id, version: current.version } : undefined,
        newValues: {
          version: created.version,
          bankName: created.bankName,
          cardNumber: `************${created.cardNumber.slice(-4)}`,
        },
      });
      return created;
    });
  }

  private async getOwnedScheduleItem(scheduleItemId: string, userId: string) {
    const result = await this.db.db
      .select({ item: paymentScheduleItems })
      .from(paymentScheduleItems)
      .innerJoin(paymentPlans, eq(paymentPlans.id, paymentScheduleItems.paymentPlanId))
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(
        serviceRegistrations,
        eq(serviceRegistrations.id, registrationPrices.registrationId),
      )
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .where(and(
        eq(paymentScheduleItems.id, scheduleItemId),
        eq(students.userId, userId),
        eq(students.isActive, true),
      ))
      .limit(1);

    if (result.length === 0) throw new NotFoundError('Schedule item');
    if (result[0].item.itemType === 'INSTALLMENT') {
      const [prepayment] = await this.db.db
        .select({ status: paymentScheduleItems.itemStatus })
        .from(paymentScheduleItems)
        .where(
          and(
            eq(paymentScheduleItems.paymentPlanId, result[0].item.paymentPlanId),
            eq(paymentScheduleItems.itemType, 'PREPAYMENT'),
          ),
        )
        .limit(1);
      if (prepayment?.status !== 'PAID') {
        throw new ConflictError('PREPAYMENT_REQUIRED', 'Prepayment must be approved first.');
      }
    }
    return result[0].item;
  }

  private async getPaymentEventDetails(txId: string) {
    const [detail] = await this.db.db
      .select({
        amount: paymentTransactions.amount,
        verifiedAt: paymentTransactions.verifiedAt,
        requestedAt: paymentTransactions.requestedAt,
        itemType: paymentScheduleItems.itemType,
        sequenceNumber: paymentScheduleItems.sequenceNumber,
        studentFirstName: students.firstName,
        studentLastName: students.lastName,
        userId: students.userId,
      })
      .from(paymentTransactions)
      .innerJoin(
        paymentScheduleItems,
        eq(paymentScheduleItems.id, paymentTransactions.paymentScheduleItemId),
      )
      .innerJoin(paymentPlans, eq(paymentPlans.id, paymentTransactions.paymentPlanId))
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(
        serviceRegistrations,
        eq(serviceRegistrations.id, registrationPrices.registrationId),
      )
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .where(eq(paymentTransactions.id, txId))
      .limit(1);
    if (!detail) return null;
    const familyParents = await this.db.db
      .select()
      .from(parents)
      .where(eq(parents.userId, detail.userId));
    const parent = familyParents.find((item) => item.isPrimaryContact) ?? familyParents[0];
    const invoice =
      detail.itemType === 'PREPAYMENT'
        ? 'پیش‌پرداخت'
        : `قسط شماره ${detail.sequenceNumber.toLocaleString('fa-IR')}`;
    const parentName = parent ? `${parent.firstName} ${parent.lastName}` : 'خانواده';
    const studentName = `${detail.studentFirstName} ${detail.studentLastName}`;
    const amountToman = Math.round(detail.amount / 10).toLocaleString('fa-IR');
    const date = (detail.verifiedAt ?? detail.requestedAt).toLocaleString('fa-IR', {
      dateStyle: 'full',
      timeStyle: 'short',
      timeZone: 'Asia/Tehran',
      hourCycle: 'h23',
    });
    return {
      userId: detail.userId,
      message: `${parentName}، ${invoice} دانش‌آموز ${studentName} را به مبلغ ${amountToman} تومان در تاریخ ${date} پرداخت کرد.`,
    };
  }

  async startOnlinePayment(scheduleItemId: string, userId: string, idempotencyKey: string, mode: 'panel' | 'onboarding' = 'panel', expectedAmount?: number): Promise<Pick<typeof paymentTransactions.$inferSelect, 'id' | 'paymentPlanId' | 'paymentScheduleItemId' | 'amount' | 'gatewayFeeAmount' | 'paymentMethod' | 'transactionStatus' | 'requestedAt'> & { checkoutUrl: string | null }> {
    if (this.gateway.enabled === false) {
      throw new AppError(
        'PAYMENT_GATEWAY_UNAVAILABLE',
        'Online payment is not available. Use the offline payment workflow.',
        503,
      );
    }
    if (await this.getPaymentMode() !== 'ONLINE') {
      throw new AppError('ONLINE_PAYMENT_DISABLED', 'Online payments are currently disabled.', 503);
    }
    const key = idempotencyKey.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(key)) {
      throw new ValidationError(
        'Idempotency-Key must be 8 to 128 characters using letters, numbers, dot, underscore, colon, or hyphen.',
      );
    }
    const item = await this.getOwnedScheduleItem(scheduleItemId, userId);
    if (expectedAmount !== undefined && expectedAmount !== item.amount) {
      throw new ConflictError('PAYMENT_AMOUNT_CHANGED', 'Payment amount changed. Refresh before confirming.');
    }
    if (item.itemStatus !== 'PENDING') {
      throw new ConflictError('PAYMENT_NOT_AVAILABLE', 'This payment item is not payable.');
    }
    const pricing = calculateOnlineFee(item.amount);
    const [pendingReceipt] = await this.db.db.select({ id: offlinePaymentSubmissions.id })
      .from(offlinePaymentSubmissions)
      .where(and(
        eq(offlinePaymentSubmissions.paymentScheduleItemId, scheduleItemId),
        eq(offlinePaymentSubmissions.status, 'PENDING_REVIEW'),
      ))
      .limit(1);
    if (pendingReceipt) {
      throw new ConflictError('PAYMENT_UNDER_REVIEW', 'A previous receipt is awaiting review.');
    }

    const fingerprint = createHash('sha256')
      .update(`${userId}\0ONLINE_GATEWAY\0${scheduleItemId}\0${item.amount}`)
      .digest('hex');
    const created = await this.db.db.transaction(async (txn) => {
      const [inserted] = await txn
        .insert(paymentTransactions)
        .values({
          id: generateId(),
          paymentPlanId: item.paymentPlanId,
          paymentScheduleItemId: scheduleItemId,
          userId,
          amount: pricing.total,
          gatewayFeeAmount: pricing.fee,
          paymentMethod: 'ONLINE_GATEWAY',
          idempotencyKey: key,
          idempotencyFingerprint: fingerprint,
          transactionStatus: 'CREATED',
        })
        .onConflictDoNothing()
        .returning(onlinePaymentResult);
      if (inserted) return inserted;

      const [existing] = await txn
        .select({
          ...onlinePaymentResult,
          idempotencyFingerprint: paymentTransactions.idempotencyFingerprint,
        })
        .from(paymentTransactions)
        .where(
          and(
            eq(paymentTransactions.userId, userId),
            eq(paymentTransactions.paymentMethod, 'ONLINE_GATEWAY'),
            eq(paymentTransactions.idempotencyKey, key),
          ),
        )
        .limit(1);
      if (!existing) {
        const [active] = await txn.select(onlinePaymentResult).from(paymentTransactions)
          .where(and(eq(paymentTransactions.paymentScheduleItemId, scheduleItemId),
            eq(paymentTransactions.userId, userId),
            eq(paymentTransactions.paymentMethod, 'ONLINE_GATEWAY'),
            inArray(paymentTransactions.transactionStatus, ['CREATED', 'REQUESTING', 'PENDING'])))
          .limit(1);
        if (active) return active;
        throw new ConflictError('IDEMPOTENCY_CONFLICT', 'The payment request conflicts with an existing operation.');
      }
      const legacyMatch =
        existing.idempotencyFingerprint === null &&
        existing.paymentScheduleItemId === scheduleItemId &&
        existing.amount === item.amount;
      if (existing.idempotencyFingerprint !== fingerprint && !legacyMatch) {
        throw new ConflictError(
          'IDEMPOTENCY_CONFLICT',
          'This idempotency key was already used for a different payment request.',
        );
      }
      return {
        id: existing.id,
        paymentPlanId: existing.paymentPlanId,
        paymentScheduleItemId: existing.paymentScheduleItemId,
        amount: existing.amount,
        gatewayFeeAmount: existing.gatewayFeeAmount,
        paymentMethod: existing.paymentMethod,
        transactionStatus: existing.transactionStatus,
        requestedAt: existing.requestedAt,
      };
    });
    if (!this.gateway.request || !this.config?.zibalCallbackBaseUrl) throw new AppError('PAYMENT_GATEWAY_UNAVAILABLE', 'Gateway callback is not configured.', 503);
    const [current] = await this.db.db.select().from(paymentTransactions).where(eq(paymentTransactions.id, created.id)).limit(1);
    if (current.gatewayAuthority && current.transactionStatus === 'PENDING') {
      const verification = await this.gateway.verify({ authority: current.gatewayAuthority, amount: current.amount });
      if (verification.verified) {
        await this.verifyOnlinePayment(current.id, userId, current.gatewayAuthority);
        return { ...created, transactionStatus: 'SUCCEEDED' as const, checkoutUrl: null };
      }
      if (verification.resultCode === 202 && verification.paymentStatus !== -1) {
        await this.db.db.update(paymentTransactions).set({ transactionStatus: 'FAILED', failureCode: verification.paymentStatus === 3 ? 'CHECKOUT_CANCELLED' : 'CHECKOUT_EXPIRED', updatedAt: new Date() })
          .where(and(eq(paymentTransactions.id, current.id), eq(paymentTransactions.transactionStatus, 'PENDING')));
        return this.startOnlinePayment(scheduleItemId, userId, idempotencyKey, mode, expectedAmount);
      }
      if (current.amount !== pricing.total) {
        throw new ConflictError('PAYMENT_AMOUNT_CHANGED', 'An earlier checkout has a different amount. Wait for its status to resolve.');
      }
      return { ...created, checkoutUrl: `https://gateway.zibal.ir/start/${current.gatewayAuthority}` };
    }
    if (current.amount !== pricing.total) {
      throw new ConflictError('PAYMENT_AMOUNT_CHANGED', 'An earlier checkout has a different amount. Wait for its status to resolve.');
    }
    if (current.transactionStatus === 'REQUESTING') {
      if (Date.now() - current.updatedAt.getTime() > 120_000) {
        await this.db.db.update(paymentTransactions).set({ transactionStatus: 'FAILED', failureCode: 'GATEWAY_REQUEST_TIMEOUT', updatedAt: new Date() })
          .where(and(eq(paymentTransactions.id, created.id), eq(paymentTransactions.transactionStatus, 'REQUESTING')));
      }
      throw new ConflictError('PAYMENT_START_IN_PROGRESS', 'Payment checkout is being prepared. Please retry shortly.');
    }
    if (current.transactionStatus !== 'CREATED') throw new ConflictError('PAYMENT_NOT_AVAILABLE', 'This checkout is no longer available.');
    const [claimed] = await this.db.db.update(paymentTransactions).set({ transactionStatus: 'REQUESTING', updatedAt: new Date() })
      .where(and(eq(paymentTransactions.id, created.id), eq(paymentTransactions.transactionStatus, 'CREATED')))
      .returning({ id: paymentTransactions.id });
    if (!claimed) throw new ConflictError('PAYMENT_START_IN_PROGRESS', 'Payment checkout is being prepared. Please retry shortly.');
    const callbackUrl = new URL('/api/v1/payments/online/callback', this.config.zibalCallbackBaseUrl);
    callbackUrl.searchParams.set('txId', created.id);
    callbackUrl.searchParams.set('mode', mode);
    try {
      const request = await this.gateway.request({ amount: created.amount, callbackUrl: callbackUrl.toString(), orderId: created.id });
      const [saved] = await this.db.db.update(paymentTransactions).set({ gatewayName: 'ZIBAL', gatewayAuthority: request.authority, transactionStatus: 'PENDING', updatedAt: new Date() })
        .where(and(eq(paymentTransactions.id, created.id), eq(paymentTransactions.transactionStatus, 'REQUESTING')))
        .returning({ id: paymentTransactions.id });
      if (!saved) throw new ConflictError('PAYMENT_START_IN_PROGRESS', 'Checkout state changed during setup.');
      return { ...created, transactionStatus: 'PENDING', checkoutUrl: request.checkoutUrl };
    } catch (error) {
      await this.db.db.update(paymentTransactions).set({ transactionStatus: 'FAILED', failureCode: 'GATEWAY_REQUEST_FAILED', updatedAt: new Date() })
        .where(and(eq(paymentTransactions.id, created.id), eq(paymentTransactions.transactionStatus, 'REQUESTING')));
      throw error;
    }
  }

  async verifyOnlinePayment(txId: string, userId: string | undefined, gatewayAuthority: string) {
    if (this.gateway.enabled === false) {
      throw new AppError(
        'PAYMENT_GATEWAY_UNAVAILABLE',
        'Online payment is not available. Use the offline payment workflow.',
        503,
      );
    }
    const tx = await this.db.db
      .select()
      .from(paymentTransactions)
      .where(userId ? and(eq(paymentTransactions.id, txId), eq(paymentTransactions.userId, userId)) : eq(paymentTransactions.id, txId))
      .limit(1);
    if (tx.length === 0) throw new NotFoundError('Transaction');
    const payerUserId = tx[0].userId;
    if (!payerUserId || tx[0].paymentMethod !== 'ONLINE_GATEWAY' || !tx[0].gatewayAuthority || tx[0].gatewayAuthority !== gatewayAuthority) {
      throw new ValidationError('Gateway tracking ID does not match this payment.');
    }

    if (tx[0].transactionStatus === 'SUCCEEDED') {
      return tx[0];
    }

    const gatewayResult = await this.gateway.verify({
      authority: tx[0].gatewayAuthority,
      amount: tx[0].amount,
    });
    if (gatewayResult.resultCode === 202 && gatewayResult.paymentStatus !== -1) {
      await this.db.db.update(paymentTransactions)
        .set({ transactionStatus: 'FAILED', failureCode: gatewayResult.paymentStatus === 3 ? 'CHECKOUT_CANCELLED' : 'GATEWAY_PAYMENT_FAILED', updatedAt: new Date() })
        .where(and(eq(paymentTransactions.id, txId), eq(paymentTransactions.transactionStatus, 'PENDING')));
      throw new ConflictError('PAYMENT_FAILED', 'The gateway reports this payment as unsuccessful. Please start a new checkout.');
    }
    const gatewayTransactionId = assertGatewayVerification(tx[0].amount, gatewayResult);

    const result = await this.db.db.transaction(async (txn) => {
      const item = await txn
        .select()
        .from(paymentScheduleItems)
        .where(eq(paymentScheduleItems.id, tx[0].paymentScheduleItemId))
        .for('update')
        .limit(1);

      const [latest] = await txn.select().from(paymentTransactions).where(eq(paymentTransactions.id, txId)).for('update').limit(1);
      if (latest.transactionStatus === 'SUCCEEDED') return latest;

      if (item[0].itemStatus !== 'PENDING') {
        throw new ConflictError('PAYMENT_NOT_AVAILABLE', 'This payment item is not payable.');
      }

      await txn
        .update(paymentTransactions)
        .set({
          transactionStatus: 'SUCCEEDED',
          gatewayTransactionId,
          verifiedAt: new Date(),
        })
        .where(eq(paymentTransactions.id, txId));

      await txn
        .update(paymentScheduleItems)
        .set({
          itemStatus: 'PAID',
          paidAmount: item[0].amount,
          paidAt: new Date(),
        })
        .where(eq(paymentScheduleItems.id, tx[0].paymentScheduleItemId));

      const planItems = await txn
        .select()
        .from(paymentScheduleItems)
        .where(eq(paymentScheduleItems.paymentPlanId, tx[0].paymentPlanId));
      const [currentPlan] = await txn
        .select({ totalAmount: paymentPlans.totalAmount })
        .from(paymentPlans)
        .where(eq(paymentPlans.id, tx[0].paymentPlanId));
      const allPaid =
        planItems.length > 0 &&
        planItems.reduce((sum, item) => sum + item.amount, 0) === currentPlan.totalAmount &&
        planItems.every((i) => i.itemStatus === 'PAID');
      const prepaid = planItems.some((i) => i.itemType === 'PREPAYMENT' && i.itemStatus === 'PAID');

      if (prepaid) {
        await txn
          .update(paymentPlans)
          .set({
            planStatus: allPaid ? 'COMPLETED' : 'ACTIVE',
            activatedAt: new Date(),
            completedAt: allPaid ? new Date() : null,
            updatedAt: new Date(),
          })
          .where(eq(paymentPlans.id, tx[0].paymentPlanId));
        const [registration] = await txn
          .select({ id: serviceRegistrations.id })
          .from(paymentPlans)
          .innerJoin(
            registrationPrices,
            eq(registrationPrices.id, paymentPlans.registrationPriceId),
          )
          .innerJoin(
            serviceRegistrations,
            eq(serviceRegistrations.id, registrationPrices.registrationId),
          )
          .where(eq(paymentPlans.id, tx[0].paymentPlanId))
          .limit(1);
        if (registration) {
          await txn
            .update(serviceRegistrations)
            .set({ registrationStatus: 'ENROLLED', updatedAt: new Date() })
            .where(eq(serviceRegistrations.id, registration.id));
        }
      }

      await this.notifications.enqueueInTransaction(txn, {
        eventId: `PAYMENT_SUCCEEDED:${txId}:${payerUserId}`,
        userId: payerUserId,
        notificationType: 'PAYMENT_SUCCEEDED',
        title: 'پرداخت با موفقیت انجام شد',
        message: `پرداخت ${item[0].amount.toLocaleString('fa-IR')} ریال با موفقیت ثبت شد.`,
        relatedEntityType: 'PAYMENT',
        relatedEntityId: txId,
      });

      return txn
        .select()
        .from(paymentTransactions)
        .where(eq(paymentTransactions.id, txId))
        .limit(1)
        .then((r) => r[0]);
    });
    return result;
  }

  async createOfflineSubmission(
    scheduleItemId: string,
    userId: string,
    data: {
      paidAt?: string;
      referenceNumber?: string;
      description?: string;
      payerName?: string;
      sourceCardLastFour?: string;
      idempotencyKey: string;
    },
  ) {
    if (await this.getPaymentMode() !== 'OFFLINE') {
      throw new AppError('OFFLINE_PAYMENT_DISABLED', 'Offline payments are currently disabled.', 503);
    }
    const item = await this.getOwnedScheduleItem(scheduleItemId, userId);
    if (item.itemStatus !== 'PENDING') {
      throw new ConflictError('PAYMENT_NOT_AVAILABLE', 'This payment item is not payable.');
    }
    const [activeOnline] = await this.db.db.select({ id: paymentTransactions.id })
      .from(paymentTransactions)
      .where(and(
        eq(paymentTransactions.paymentScheduleItemId, scheduleItemId),
        eq(paymentTransactions.paymentMethod, 'ONLINE_GATEWAY'),
        inArray(paymentTransactions.transactionStatus, ['CREATED', 'REQUESTING', 'PENDING']),
      )).limit(1);
    if (activeOnline) throw new ConflictError('PAYMENT_IN_PROGRESS', 'An online checkout is still in progress.');
    const destination = await this.getActiveOfflineDestination();
    // The receipt image is the evidence. Legacy metadata is optional and must
    // not prevent a family from submitting an otherwise valid receipt.
    const paidAt = data.paidAt ? new Date(data.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime())) throw new ValidationError('تاریخ پرداخت معتبر نیست.');
    if (paidAt > new Date()) throw new ValidationError('تاریخ پرداخت نمی‌تواند در آینده باشد.');
    if (data.sourceCardLastFour && !/^\d{4}$/.test(data.sourceCardLastFour)) {
      throw new ValidationError('چهار رقم آخر کارت مبدأ باید دقیقاً چهار رقم باشد.');
    }
    const id = generateId();
    const [created] = await this.db.db
      .insert(offlinePaymentSubmissions)
      .values({
        id,
        paymentPlanId: item.paymentPlanId,
        paymentScheduleItemId: scheduleItemId,
        payerUserId: userId,
        destinationId: destination.id,
        destinationSnapshot: {
          version: destination.version,
          accountOwner: destination.accountOwner,
          bankName: destination.bankName,
          cardNumber: destination.cardNumber,
          iban: destination.iban,
          accountNumber: destination.accountNumber,
        },
        submittedAmount: item.amount,
        paidAt,
        payerName: data.payerName?.trim() ?? null,
        sourceCardLastFour: data.sourceCardLastFour ?? null,
        referenceNumber: data.referenceNumber?.trim() || `RECEIPT-${data.idempotencyKey}`,
        note: data.description?.trim() ?? null,
        idempotencyKey: data.idempotencyKey,
        status: 'DRAFT',
      })
      .onConflictDoNothing()
      .returning({ id: offlinePaymentSubmissions.id });
    if (!created) {
      const [replay] = await this.db.db
        .select({
          id: offlinePaymentSubmissions.id,
          paymentScheduleItemId: offlinePaymentSubmissions.paymentScheduleItemId,
        })
        .from(offlinePaymentSubmissions)
        .where(
          and(
            eq(offlinePaymentSubmissions.payerUserId, userId),
            eq(offlinePaymentSubmissions.idempotencyKey, data.idempotencyKey),
          ),
        )
        .limit(1);
      if (replay?.paymentScheduleItemId === scheduleItemId) return replay.id;
      const [recoverableDraft] = await this.db.db
        .select({ id: offlinePaymentSubmissions.id })
        .from(offlinePaymentSubmissions)
        .where(
          and(
            eq(offlinePaymentSubmissions.payerUserId, userId),
            eq(offlinePaymentSubmissions.paymentScheduleItemId, scheduleItemId),
            eq(offlinePaymentSubmissions.status, 'DRAFT'),
          ),
        )
        .limit(1);
      if (recoverableDraft) return recoverableDraft.id;
      throw new ConflictError(
        'OFFLINE_PAYMENT_PENDING',
        'An offline payment receipt is already awaiting admin review for this installment.',
      );
    }
    return id;
  }

  private async getScheduleItemOwner(scheduleItemId: string) {
    const [owner] = await this.db.db
      .select({ userId: students.userId })
      .from(paymentScheduleItems)
      .innerJoin(paymentPlans, eq(paymentPlans.id, paymentScheduleItems.paymentPlanId))
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(
        serviceRegistrations,
        eq(serviceRegistrations.id, registrationPrices.registrationId),
      )
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .where(eq(paymentScheduleItems.id, scheduleItemId))
      .limit(1);
    if (!owner) throw new NotFoundError('Schedule item');
    return owner.userId;
  }

  async createOfflineSubmissionForAdmin(
    scheduleItemId: string,
    adminId: string,
    data: {
      paidAt?: string;
      referenceNumber?: string;
      description?: string;
      payerName?: string;
      sourceCardLastFour?: string;
      idempotencyKey: string;
    },
  ) {
    const userId = await this.getScheduleItemOwner(scheduleItemId);
    const submissionId = await this.createOfflineSubmission(scheduleItemId, userId, data);
    await this.audit?.record({
      actorType: 'ADMIN',
      actorId: adminId,
      action: 'ADMIN_OFFLINE_PAYMENT_DRAFT_CREATED',
      entityType: 'OFFLINE_PAYMENT_SUBMISSION',
      entityId: submissionId,
      newValues: { scheduleItemId, payerUserId: userId },
    });
    return { submissionId };
  }

  private async getSubmissionOwner(submissionId: string) {
    const [submission] = await this.db.db
      .select({ payerUserId: offlinePaymentSubmissions.payerUserId })
      .from(offlinePaymentSubmissions)
      .where(eq(offlinePaymentSubmissions.id, submissionId))
      .limit(1);
    if (!submission) throw new NotFoundError('Offline payment submission');
    return submission.payerUserId;
  }

  async authorizeReceiptUploadForAdmin(
    submissionId: string,
    input: { declaredMime: 'image/jpeg' | 'image/png'; declaredSize: number },
  ) {
    return this.authorizeReceiptUpload(
      submissionId,
      await this.getSubmissionOwner(submissionId),
      input,
    );
  }

  async completeAndApproveReceiptForAdmin(submissionId: string, adminId: string) {
    const completed = await this.completeReceiptUpload(
      submissionId,
      await this.getSubmissionOwner(submissionId),
    );
    return this.approveOfflinePayment(submissionId, adminId, completed.version);
  }

  async authorizeReceiptUpload(
    submissionId: string,
    userId: string,
    input: { declaredMime: 'image/jpeg' | 'image/png'; declaredSize: number },
  ) {
    if (!this.storage || !this.config)
      throw new AppError('RECEIPT_STORAGE_UNAVAILABLE', 'Receipt storage is not configured.', 503);
    const [submission] = await this.db.db
      .select()
      .from(offlinePaymentSubmissions)
      .where(
        and(
          eq(offlinePaymentSubmissions.id, submissionId),
          eq(offlinePaymentSubmissions.payerUserId, userId),
        ),
      )
      .limit(1);
    if (!submission) throw new NotFoundError('Offline payment submission');
    if (submission.status !== 'DRAFT')
      throw new ConflictError('RECEIPT_NOT_DRAFT', 'Only a draft receipt can be uploaded.');
    if (input.declaredSize > this.config.studentPhotoMaxBytes)
      throw new ValidationError('Receipt image is too large.');
    const extension = input.declaredMime === 'image/png' ? '.png' : '.jpg';
    const key = `payment-receipts/raw/${generateId()}${extension}`;
    const uploadUrl = this.storage.presignPut(
      key,
      input.declaredMime,
      this.config.studentPhotoUploadUrlTtlSeconds,
    );
    await this.db.db
      .update(offlinePaymentSubmissions)
      .set({
        receiptObjectKey: key,
        receiptMime: input.declaredMime,
        receiptSize: input.declaredSize,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(offlinePaymentSubmissions.id, submissionId),
          eq(offlinePaymentSubmissions.status, 'DRAFT'),
        ),
      );
    if (submission.receiptObjectKey && submission.receiptObjectKey !== key) {
      await this.storage.deleteObject(submission.receiptObjectKey).catch(() => undefined);
    }
    return {
      uploadUrl,
      expiresInSeconds: this.config.studentPhotoUploadUrlTtlSeconds,
      maxBytes: this.config.studentPhotoMaxBytes,
    };
  }

  async completeReceiptUpload(submissionId: string, userId: string) {
    if (!this.storage || !this.config)
      throw new AppError('RECEIPT_STORAGE_UNAVAILABLE', 'Receipt storage is not configured.', 503);
    const [submission] = await this.db.db
      .select()
      .from(offlinePaymentSubmissions)
      .where(
        and(
          eq(offlinePaymentSubmissions.id, submissionId),
          eq(offlinePaymentSubmissions.payerUserId, userId),
        ),
      )
      .limit(1);
    if (!submission) throw new NotFoundError('Offline payment submission');
    if (submission.status === 'PENDING_REVIEW') return submission;
    if (submission.status !== 'DRAFT' || !submission.receiptObjectKey)
      throw new ConflictError('RECEIPT_NOT_AUTHORIZED', 'Authorize and upload a receipt first.');
    const rawKey = submission.receiptObjectKey;
    const head = await this.storage.headObject(rawKey).catch(() => null);
    if (
      head &&
      (head.size !== submission.receiptSize || head.size > this.config.studentPhotoMaxBytes)
    ) {
      throw new ValidationError('Uploaded receipt size does not match the declared file.');
    }
    const raw = await getObjectAfterWrite(this.storage, rawKey, this.config.studentPhotoMaxBytes);
    if (!raw)
      throw new AppError(
        'RECEIPT_STORAGE_NOT_READY',
        'ذخیره تصویر رسید هنوز نهایی نشده است. چند لحظه بعد دوباره تلاش کنید.',
        503,
      );
    if (raw.length !== submission.receiptSize || raw.length > this.config.studentPhotoMaxBytes) {
      throw new ValidationError('Uploaded receipt size does not match the declared file.');
    }
    let processed;
    try {
      processed = await processReceiptImage(raw, {
        maxBytes: this.config.studentPhotoMaxBytes,
        maxPixels: this.config.studentPhotoMaxPixels,
        maxAxis: this.config.studentPhotoMaxAxis,
      });
      if (processed.sourceMime !== submission.receiptMime) throw new Error('MIME_MISMATCH');
    } catch {
      await this.storage.deleteObject(rawKey).catch(() => undefined);
      throw new ValidationError('Receipt must be a valid JPEG or PNG image.');
    }
    const canonicalKey = `payment-receipts/canonical/${generateId()}.jpg`;
    await this.storage.putObject(canonicalKey, processed.canonical, processed.mime);
    let updated;
    try {
      [updated] = await this.db.db.transaction(async (txn) => {
        const [saved] = await txn
          .update(offlinePaymentSubmissions)
          .set({
            receiptObjectKey: canonicalKey,
            receiptMime: processed.mime,
            receiptSize: processed.size,
            receiptWidth: processed.width,
            receiptHeight: processed.height,
            receiptChecksum: processed.checksum,
            status: 'PENDING_REVIEW',
            submittedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(offlinePaymentSubmissions.id, submissionId),
              eq(offlinePaymentSubmissions.status, 'DRAFT'),
            ),
          )
          .returning();
        if (!saved)
          throw new ConflictError('RECEIPT_NOT_DRAFT', 'Receipt state changed while uploading.');
        await this.notifications.enqueueInTransaction(txn, {
          eventId: `OFFLINE_PAYMENT_SUBMITTED:${submissionId}:${userId}`,
          userId,
          notificationType: 'OFFLINE_PAYMENT_SUBMITTED',
          title: 'رسید پرداخت ارسال شد',
          message: 'رسید شما برای بررسی مدیریت ثبت شد. ارسال رسید به معنی تأیید پرداخت نیست.',
          relatedEntityType: 'OFFLINE_PAYMENT_SUBMISSION',
          relatedEntityId: submissionId,
        });
        return [saved];
      });
    } catch (error) {
      await this.storage.deleteObject(canonicalKey).catch(() => undefined);
      const [current] = await this.db.db
        .select()
        .from(offlinePaymentSubmissions)
        .where(
          and(
            eq(offlinePaymentSubmissions.id, submissionId),
            eq(offlinePaymentSubmissions.payerUserId, userId),
          ),
        )
        .limit(1);
      if (current?.status === 'PENDING_REVIEW') return current;
      throw error;
    }
    await this.storage.deleteObject(rawKey).catch(() => undefined);
    return updated;
  }

  async getReceiptView(submissionId: string, actorId: string, admin = false) {
    if (!this.storage || !this.config)
      throw new AppError('RECEIPT_STORAGE_UNAVAILABLE', 'Receipt storage is not configured.', 503);
    const filters = [eq(offlinePaymentSubmissions.id, submissionId)];
    if (!admin) filters.push(eq(offlinePaymentSubmissions.payerUserId, actorId));
    const [submission] = await this.db.db
      .select()
      .from(offlinePaymentSubmissions)
      .where(and(...filters))
      .limit(1);
    if (!submission?.receiptObjectKey || submission.status === 'DRAFT')
      throw new NotFoundError('Receipt');
    return {
      viewUrl: this.storage.presignGet(
        submission.receiptObjectKey,
        this.config.studentPhotoViewUrlTtlSeconds,
      ),
      expiresInSeconds: this.config.studentPhotoViewUrlTtlSeconds,
    };
  }

  async approveOfflinePayment(submissionId: string, adminId: string, version: number) {
    const result = await this.db.db.transaction(async (txn) => {
      const [submission] = await txn
        .select()
        .from(offlinePaymentSubmissions)
        .where(eq(offlinePaymentSubmissions.id, submissionId))
        .for('update')
        .limit(1);
      if (!submission) throw new NotFoundError('Offline payment submission');
      if (submission.status !== 'PENDING_REVIEW' || submission.version !== version) {
        throw new ConflictError(
          'OFFLINE_PAYMENT_NOT_PENDING',
          'این رسید قبلاً بررسی شده یا وضعیت آن تغییر کرده است. صفحه را تازه کنید.',
        );
      }
      const [item] = await txn
        .select()
        .from(paymentScheduleItems)
        .where(eq(paymentScheduleItems.id, submission.paymentScheduleItemId))
        .for('update')
        .limit(1);
      if (!item) throw new NotFoundError('Schedule item');
      if (item.itemStatus !== 'PENDING') {
        throw new ConflictError('PAYMENT_NOT_AVAILABLE', 'Schedule item is not payable.');
      }
      const [lockedPlan] = await txn
        .select({ id: paymentPlans.id })
        .from(paymentPlans)
        .where(eq(paymentPlans.id, submission.paymentPlanId))
        .for('update')
        .limit(1);
      if (!lockedPlan) throw new NotFoundError('Payment plan');
      if (submission.submittedAmount !== item.amount)
        throw new ConflictError(
          'OFFLINE_PAYMENT_AMOUNT_MISMATCH',
          'Submitted amount does not match the schedule item.',
        );
      const transactionId = generateId();
      await txn.insert(paymentTransactions).values({
        id: transactionId,
        paymentPlanId: submission.paymentPlanId,
        paymentScheduleItemId: submission.paymentScheduleItemId,
        userId: submission.payerUserId,
        amount: submission.submittedAmount,
        paymentMethod: 'OFFLINE_RECEIPT',
        transactionStatus: 'SUCCEEDED',
        requestedAt: submission.paidAt,
        verifiedAt: new Date(),
        recordedByAdminId: adminId,
      });
      const [approved] = await txn
        .update(offlinePaymentSubmissions)
        .set({
          status: 'APPROVED',
          version: version + 1,
          reviewerAdminId: adminId,
          reviewedAt: new Date(),
          transactionId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(offlinePaymentSubmissions.id, submissionId),
            eq(offlinePaymentSubmissions.status, 'PENDING_REVIEW'),
            eq(offlinePaymentSubmissions.version, version),
          ),
        )
        .returning();
      if (!approved)
        throw new ConflictError(
          'OFFLINE_PAYMENT_NOT_PENDING',
          'وضعیت رسید هم‌زمان تغییر کرده است. صفحه را تازه کنید.',
        );
      await txn
        .update(paymentScheduleItems)
        .set({
          itemStatus: 'PAID',
          paidAmount: submission.submittedAmount,
          paidAt: new Date(),
        })
        .where(eq(paymentScheduleItems.id, submission.paymentScheduleItemId));

      const planItems = await txn
        .select()
        .from(paymentScheduleItems)
        .where(eq(paymentScheduleItems.paymentPlanId, submission.paymentPlanId));
      const [currentPlan] = await txn
        .select({ totalAmount: paymentPlans.totalAmount })
        .from(paymentPlans)
        .where(eq(paymentPlans.id, submission.paymentPlanId));
      const prepaid = planItems.some(
        (scheduleItem) =>
          scheduleItem.itemType === 'PREPAYMENT' && scheduleItem.itemStatus === 'PAID',
      );
      const allPaid =
        planItems.length > 0 &&
        planItems.reduce((sum, item) => sum + item.amount, 0) === currentPlan.totalAmount &&
        planItems.every((scheduleItem) => scheduleItem.itemStatus === 'PAID');

      if (prepaid) {
        await txn
          .update(paymentPlans)
          .set({
            planStatus: allPaid ? 'COMPLETED' : 'ACTIVE',
            activatedAt: new Date(),
            completedAt: allPaid ? new Date() : null,
            updatedAt: new Date(),
          })
          .where(eq(paymentPlans.id, submission.paymentPlanId));
        const [registration] = await txn
          .select({ id: serviceRegistrations.id })
          .from(paymentPlans)
          .innerJoin(
            registrationPrices,
            eq(registrationPrices.id, paymentPlans.registrationPriceId),
          )
          .innerJoin(
            serviceRegistrations,
            eq(serviceRegistrations.id, registrationPrices.registrationId),
          )
          .where(eq(paymentPlans.id, submission.paymentPlanId))
          .limit(1);
        if (registration) {
          await txn
            .update(serviceRegistrations)
            .set({ registrationStatus: 'ENROLLED', updatedAt: new Date() })
            .where(eq(serviceRegistrations.id, registration.id));
        }
      }

      await this.notifications.enqueueInTransaction(txn, {
        eventId: `PAYMENT_APPROVED:${submissionId}:${submission.payerUserId}`,
        userId: submission.payerUserId,
        notificationType: 'PAYMENT_APPROVED',
        title: 'پرداخت تأیید شد',
        message: 'وضعیت پرداخت شما توسط مدیریت تأیید شد. جزئیات در پنل قابل مشاهده است.',
        relatedEntityType: 'OFFLINE_PAYMENT_SUBMISSION',
        relatedEntityId: submissionId,
      });
      await this.audit?.recordInTransaction(txn, {
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'OFFLINE_PAYMENT_APPROVED',
        entityType: 'OFFLINE_PAYMENT_SUBMISSION',
        entityId: submissionId,
        previousValues: { status: submission.status, version },
        newValues: { status: 'APPROVED', transactionId },
      });
      return approved;
    });
    return result;
  }

  async rejectOfflinePayment(
    submissionId: string,
    adminId: string,
    reason: string,
    version: number,
  ) {
    await this.db.db.transaction(async (txn) => {
      const [pending] = await txn
        .select()
        .from(offlinePaymentSubmissions)
        .where(eq(offlinePaymentSubmissions.id, submissionId))
        .for('update')
        .limit(1);
      if (!pending) throw new NotFoundError('Offline payment submission');
      if (pending.status !== 'PENDING_REVIEW' || pending.version !== version) {
        throw new ConflictError(
          'OFFLINE_PAYMENT_NOT_PENDING',
          'This receipt is no longer pending at the reviewed version.',
        );
      }
      const [rejected] = await txn
        .update(offlinePaymentSubmissions)
        .set({
          status: 'REJECTED',
          version: version + 1,
          rejectionReason: reason.trim(),
          reviewerAdminId: adminId,
          reviewedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(offlinePaymentSubmissions.id, submissionId),
            eq(offlinePaymentSubmissions.status, 'PENDING_REVIEW'),
            eq(offlinePaymentSubmissions.version, version),
          ),
        )
        .returning();
      if (!rejected) {
        throw new ConflictError(
          'OFFLINE_PAYMENT_NOT_PENDING',
          'Only a pending offline payment can be rejected.',
        );
      }
      await this.notifications.enqueueInTransaction(txn, {
        eventId: `PAYMENT_REJECTED:${submissionId}:${rejected.payerUserId}`,
        userId: rejected.payerUserId,
        notificationType: 'OFFLINE_PAYMENT_CORRECTION_REQUIRED',
        title: 'پرداخت تأیید نشد',
        message: 'رسید پرداخت نیاز به اصلاح دارد. دلیل امن در پنل قابل مشاهده است.',
        relatedEntityType: 'OFFLINE_PAYMENT_SUBMISSION',
        relatedEntityId: submissionId,
      });
      await this.audit?.recordInTransaction(txn, {
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'OFFLINE_PAYMENT_REJECTED',
        entityType: 'OFFLINE_PAYMENT_SUBMISSION',
        entityId: submissionId,
        previousValues: { status: pending.status, version },
        newValues: { status: 'REJECTED', reason: reason.trim() },
      });
      return rejected;
    });

    return { rejected: true };
  }

  async resetOfflinePaymentForResubmission(submissionId: string, adminId: string, version: number) {
    const keys = await this.db.db.transaction(async (txn) => {
      const [submission] = await txn
        .select()
        .from(offlinePaymentSubmissions)
        .where(eq(offlinePaymentSubmissions.id, submissionId))
        .for('update')
        .limit(1);
      if (!submission) throw new NotFoundError('Offline payment submission');
      if (submission.version !== version) {
        throw new ConflictError(
          'OFFLINE_PAYMENT_CHANGED',
          'وضعیت رسید تغییر کرده است. صفحه را تازه کنید.',
        );
      }
      const [item] = await txn
        .select()
        .from(paymentScheduleItems)
        .where(eq(paymentScheduleItems.id, submission.paymentScheduleItemId))
        .for('update')
        .limit(1);
      if (!item) throw new NotFoundError('Schedule item');
      const approved = submission.status === 'APPROVED';
      if (approved !== Boolean(submission.transactionId) ||
          item.paymentPlanId !== submission.paymentPlanId ||
          (approved && item.itemStatus !== 'PAID') ||
          !['APPROVED', 'PENDING_REVIEW', 'REJECTED'].includes(submission.status)) {
        throw new ConflictError('OFFLINE_PAYMENT_NOT_RESETTABLE', 'وضعیت رسید برای بازنشانی معتبر نیست.');
      }

      if (approved) {
        const [transaction] = await txn.select().from(paymentTransactions)
          .where(eq(paymentTransactions.id, submission.transactionId!)).for('update').limit(1);
        if (!transaction || transaction.transactionStatus !== 'SUCCEEDED' ||
            transaction.paymentMethod !== 'OFFLINE_RECEIPT' ||
            transaction.paymentScheduleItemId !== submission.paymentScheduleItemId ||
            transaction.paymentPlanId !== submission.paymentPlanId ||
            transaction.userId !== submission.payerUserId ||
            transaction.amount !== item.amount) {
          throw new ConflictError('OFFLINE_PAYMENT_NOT_RESETTABLE', 'ثبت مالی رسید با پرداخت مورد انتظار همخوانی ندارد.');
        }
      }

      await this.audit?.recordInTransaction(txn, {
        actorType: 'ADMIN',
        actorId: adminId,
        action: 'OFFLINE_PAYMENT_RESET_FOR_RESUBMISSION',
        entityType: 'OFFLINE_PAYMENT_SUBMISSION',
        entityId: submissionId,
        previousValues: {
          status: submission.status,
          version: submission.version,
          transactionId: submission.transactionId,
        },
        newValues: { resetForResubmission: true, status: approved ? 'SUPERSEDED' : 'DELETED', transactionStatus: approved ? 'REVERSED' : null },
      });

      if (approved) {
        await txn.update(offlinePaymentSubmissions)
          .set({ status: 'SUPERSEDED', version: version + 1, updatedAt: new Date() })
          .where(eq(offlinePaymentSubmissions.id, submissionId));
        await txn.execute(sql`SELECT set_config('app.offline_payment_reset', 'on', true)`);
        await txn.update(paymentTransactions)
          .set({ transactionStatus: 'REVERSED', failureCode: 'ADMIN_RECEIPT_RESET', updatedAt: new Date() })
          .where(eq(paymentTransactions.id, submission.transactionId!));
        await txn
          .update(paymentScheduleItems)
          .set({ itemStatus: 'PENDING', paidAmount: 0, paidAt: null, updatedAt: new Date() })
          .where(eq(paymentScheduleItems.id, submission.paymentScheduleItemId));

        const planItems = await txn
          .select()
          .from(paymentScheduleItems)
          .where(eq(paymentScheduleItems.paymentPlanId, submission.paymentPlanId));
        const [currentPlan] = await txn
          .select({ totalAmount: paymentPlans.totalAmount })
          .from(paymentPlans)
          .where(eq(paymentPlans.id, submission.paymentPlanId));
        const prepaymentPaid = planItems.some(
          (candidate) => candidate.itemType === 'PREPAYMENT' && candidate.itemStatus === 'PAID',
        );
        const allPaid =
          planItems.length > 0 &&
          planItems.reduce((sum, item) => sum + item.amount, 0) === currentPlan.totalAmount &&
          planItems.every((candidate) => candidate.itemStatus === 'PAID');
        await txn
          .update(paymentPlans)
          .set({
            planStatus: allPaid ? 'COMPLETED' : prepaymentPaid ? 'ACTIVE' : 'PENDING',
            activatedAt: prepaymentPaid ? new Date() : null,
            completedAt: allPaid ? new Date() : null,
            updatedAt: new Date(),
          })
          .where(eq(paymentPlans.id, submission.paymentPlanId));
        if (item.itemType === 'PREPAYMENT') {
          const [registration] = await txn
            .select({ id: serviceRegistrations.id })
            .from(paymentPlans)
            .innerJoin(
              registrationPrices,
              eq(registrationPrices.id, paymentPlans.registrationPriceId),
            )
            .innerJoin(
              serviceRegistrations,
              eq(serviceRegistrations.id, registrationPrices.registrationId),
            )
            .where(eq(paymentPlans.id, submission.paymentPlanId))
            .limit(1);
          if (registration) {
            await txn
              .update(serviceRegistrations)
              .set({ registrationStatus: 'CONTRACT_ACCEPTED', updatedAt: new Date() })
              .where(eq(serviceRegistrations.id, registration.id));
          }
        }
      } else {
        await txn.delete(offlinePaymentSubmissions).where(eq(offlinePaymentSubmissions.id, submissionId));
      }
      await this.notifications.enqueueInTransaction(txn, {
        eventId: `PAYMENT_RESUBMISSION_REQUESTED:${submissionId}:${submission.payerUserId}`,
        userId: submission.payerUserId,
        notificationType: 'OFFLINE_PAYMENT_CORRECTION_REQUIRED',
        title: 'ارسال دوباره رسید پرداخت',
        message: 'رسید قبلی توسط مدیریت بازنشانی شد. اکنون می‌توانید رسید جدیدی ارسال کنید.',
        relatedEntityType: 'PAYMENT_SCHEDULE_ITEM',
        relatedEntityId: submission.paymentScheduleItemId,
      });
      return approved ? [] : [submission.receiptObjectKey].filter((key): key is string => Boolean(key));
    });
    await Promise.all(keys.map((key) => this.storage?.deleteObject(key).catch(() => undefined)));
    return { reset: true };
  }

  async listOfflineSubmissions(userId: string) {
    return this.db.db
      .select({
        submission: offlinePaymentSubmissions,
        itemType: paymentScheduleItems.itemType,
        sequenceNumber: paymentScheduleItems.sequenceNumber,
        expectedAmount: paymentScheduleItems.amount,
        studentFirstName: students.firstName,
        studentLastName: students.lastName,
      })
      .from(offlinePaymentSubmissions)
      .innerJoin(
        paymentScheduleItems,
        eq(paymentScheduleItems.id, offlinePaymentSubmissions.paymentScheduleItemId),
      )
      .innerJoin(paymentPlans, eq(paymentPlans.id, offlinePaymentSubmissions.paymentPlanId))
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(
        serviceRegistrations,
        eq(serviceRegistrations.id, registrationPrices.registrationId),
      )
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .where(and(eq(offlinePaymentSubmissions.payerUserId, userId), ne(offlinePaymentSubmissions.status, 'SUPERSEDED')))
      .orderBy(desc(offlinePaymentSubmissions.createdAt), desc(offlinePaymentSubmissions.id))
      .limit(100)
      .then((rows) => rows.map(({ submission, ...context }) => ({ ...submission, ...context })));
  }

  async listOfflineSubmissionsForAdmin(
    query: {
      status?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
      itemType?: 'PREPAYMENT' | 'INSTALLMENT';
      page?: number;
      pageSize?: number;
      q?: string;
      routeId?: string;
      driverId?: string;
    } = {},
  ) {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.min(50, Math.max(1, query.pageSize ?? 20));
    const filters = [inArray(offlinePaymentSubmissions.status, ['PENDING_REVIEW', 'APPROVED', 'REJECTED'])];
    if (query.status) filters.push(eq(offlinePaymentSubmissions.status, query.status));
    if (query.itemType) filters.push(eq(paymentScheduleItems.itemType, query.itemType));
    if (query.routeId || query.driverId) {
      filters.push(sql`exists (select 1 from transport_service_run_students rs
        join transport_service_runs run on run.id = rs.service_run_id
        where rs.student_id = ${students.id} and rs.is_active and run.is_active
        ${query.routeId ? sql`and run.id = ${query.routeId}` : sql``}
        ${query.driverId ? sql`and run.driver_id = ${query.driverId}` : sql``})`);
    }
    if (query.q?.trim()) {
      const pattern = `%${query.q.trim()}%`;
      filters.push(
        or(
          ilike(students.firstName, pattern),
          ilike(students.lastName, pattern),
          ilike(students.nationalId, pattern),
          ilike(offlinePaymentSubmissions.referenceNumber, pattern),
          ilike(sql<string>`${students.firstName} || ' ' || ${students.lastName}`, pattern),
        )!,
      );
    }
    const where = and(...filters);
    const rows = await this.db.db
      .select({
        submission: offlinePaymentSubmissions,
        itemType: paymentScheduleItems.itemType,
        sequenceNumber: paymentScheduleItems.sequenceNumber,
        expectedAmount: paymentScheduleItems.amount,
        dueDate: paymentScheduleItems.dueDate,
        studentId: students.id,
        studentFirstName: students.firstName,
        studentLastName: students.lastName,
      })
      .from(offlinePaymentSubmissions)
      .innerJoin(
        paymentScheduleItems,
        eq(paymentScheduleItems.id, offlinePaymentSubmissions.paymentScheduleItemId),
      )
      .innerJoin(paymentPlans, eq(paymentPlans.id, offlinePaymentSubmissions.paymentPlanId))
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(
        serviceRegistrations,
        eq(serviceRegistrations.id, registrationPrices.registrationId),
      )
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .innerJoin(users, eq(users.id, students.userId))
      .where(and(where, eq(students.isActive, true), eq(users.accountStatus, 'ACTIVE')))
      .orderBy(desc(offlinePaymentSubmissions.createdAt), desc(offlinePaymentSubmissions.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const [{ value }] = await this.db.db
      .select({ value: count() })
      .from(offlinePaymentSubmissions)
      .innerJoin(
        paymentScheduleItems,
        eq(paymentScheduleItems.id, offlinePaymentSubmissions.paymentScheduleItemId),
      )
      .innerJoin(paymentPlans, eq(paymentPlans.id, offlinePaymentSubmissions.paymentPlanId))
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(
        serviceRegistrations,
        eq(serviceRegistrations.id, registrationPrices.registrationId),
      )
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .innerJoin(users, eq(users.id, students.userId))
      .where(and(where, eq(students.isActive, true), eq(users.accountStatus, 'ACTIVE')));
    const payerIds = [...new Set(rows.map(({ submission }) => submission.payerUserId))];
    const familyRows = payerIds.length
      ? await this.db.db.select().from(parents).where(inArray(parents.userId, payerIds))
      : [];
    return {
      items: rows.map(({ submission, ...context }) => {
        const family =
          familyRows.find(
            (candidate) =>
              candidate.userId === submission.payerUserId && candidate.isPrimaryContact,
          ) ?? familyRows.find((candidate) => candidate.userId === submission.payerUserId);
        return {
          ...submission,
          ...context,
          studentName: `${context.studentFirstName} ${context.studentLastName}`,
          familyName: family ? `${family.firstName} ${family.lastName}` : '—',
        };
      }),
      total: Number(value),
      page,
      pageSize,
    };
  }

  async getPayments(userId: string) {
    return this.db.db
      .select()
      .from(paymentTransactions)
      .where(
        and(
          eq(paymentTransactions.userId, userId),
          eq(paymentTransactions.paymentMethod, 'MANUAL_ADMIN_ENTRY'),
        ),
      )
      .orderBy(desc(paymentTransactions.createdAt), desc(paymentTransactions.id))
      .limit(PAYMENT_TRANSACTION_HISTORY_LIMIT);
  }

  async getOverview(userId: string) {
    const plans = await this.db.db
      .select({
        plan: paymentPlans,
        studentId: students.id,
        studentFirstName: students.firstName,
        studentLastName: students.lastName,
      })
      .from(paymentPlans)
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(
        serviceRegistrations,
        eq(serviceRegistrations.id, registrationPrices.registrationId),
      )
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .where(eq(students.userId, userId))
      .orderBy(desc(paymentPlans.createdAt), desc(paymentPlans.id))
      .limit(FAMILY_PAYMENT_PLAN_LIST_LIMIT);

    return Promise.all(
      plans.map(async ({ plan, ...student }) => {
        const [items, transactions] = await Promise.all([
          this.db.db
            .select()
            .from(paymentScheduleItems)
            .where(eq(paymentScheduleItems.paymentPlanId, plan.id))
            .orderBy(paymentScheduleItems.sequenceNumber),
          this.db.db
            .select()
            .from(paymentTransactions)
            .where(eq(paymentTransactions.paymentPlanId, plan.id))
            .orderBy(desc(paymentTransactions.createdAt), desc(paymentTransactions.id))
            .limit(PAYMENT_TRANSACTION_HISTORY_LIMIT),
        ]);
        return { plan, ...student, items, transactions };
      }),
    );
  }

  async listOnlinePaymentsForAdmin(query: {
    page?: number; pageSize?: number; q?: string;
    status?: 'SUCCEEDED' | 'PENDING' | 'FAILED';
    itemType?: 'PREPAYMENT' | 'INSTALLMENT'; routeId?: string; driverId?: string;
  } = {}) {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.min(50, Math.max(1, query.pageSize ?? 20));
    const filters = [eq(paymentTransactions.paymentMethod, 'ONLINE_GATEWAY')];
    if (query.status === 'PENDING') filters.push(inArray(paymentTransactions.transactionStatus, ['CREATED', 'REQUESTING', 'PENDING']));
    else if (query.status) filters.push(eq(paymentTransactions.transactionStatus, query.status));
    if (query.itemType) filters.push(eq(paymentScheduleItems.itemType, query.itemType));
    if (query.routeId || query.driverId) {
      filters.push(sql`exists (select 1 from transport_service_run_students rs
        join transport_service_runs run on run.id = rs.service_run_id
        where rs.student_id = ${students.id} and rs.is_active and run.is_active
        ${query.routeId ? sql`and run.id = ${query.routeId}` : sql``}
        ${query.driverId ? sql`and run.driver_id = ${query.driverId}` : sql``})`);
    }
    if (query.q?.trim()) {
      const pattern = `%${query.q.trim()}%`;
      filters.push(or(
        ilike(students.firstName, pattern), ilike(students.lastName, pattern),
        ilike(students.nationalId, pattern),
        ilike(sql<string>`${students.firstName} || ' ' || ${students.lastName}`, pattern),
        ilike(paymentTransactions.gatewayTransactionId, pattern),
        sql`exists (select 1 from parents p where p.user_id = ${students.userId}
          and (p.first_name ilike ${pattern} or p.last_name ilike ${pattern}
            or (p.first_name || ' ' || p.last_name) ilike ${pattern}))`,
      )!);
    }
    const where = and(...filters);
    const rows = await this.db.db.select({
      transaction: paymentTransactions,
      itemType: paymentScheduleItems.itemType,
      sequenceNumber: paymentScheduleItems.sequenceNumber,
      dueDate: paymentScheduleItems.dueDate,
      studentId: students.id,
      studentFirstName: students.firstName,
      studentLastName: students.lastName,
      userId: students.userId,
      planTotal: paymentPlans.totalAmount,
      planStatus: paymentPlans.planStatus,
    }).from(paymentTransactions)
      .innerJoin(paymentScheduleItems, eq(paymentScheduleItems.id, paymentTransactions.paymentScheduleItemId))
      .innerJoin(paymentPlans, eq(paymentPlans.id, paymentTransactions.paymentPlanId))
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(serviceRegistrations, eq(serviceRegistrations.id, registrationPrices.registrationId))
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .innerJoin(users, eq(users.id, students.userId))
      .where(where)
      .orderBy(desc(paymentTransactions.requestedAt), desc(paymentTransactions.id))
      .limit(pageSize).offset((page - 1) * pageSize);
    const [{ value }] = await this.db.db.select({ value: count() }).from(paymentTransactions)
      .innerJoin(paymentScheduleItems, eq(paymentScheduleItems.id, paymentTransactions.paymentScheduleItemId))
      .innerJoin(paymentPlans, eq(paymentPlans.id, paymentTransactions.paymentPlanId))
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(serviceRegistrations, eq(serviceRegistrations.id, registrationPrices.registrationId))
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .innerJoin(users, eq(users.id, students.userId)).where(where);
    const planIds = [...new Set(rows.map((row) => row.transaction.paymentPlanId))];
    const userIds = [...new Set(rows.map((row) => row.userId))];
    const [planItems, familyRows] = await Promise.all([
      planIds.length ? this.db.db.select().from(paymentScheduleItems).where(inArray(paymentScheduleItems.paymentPlanId, planIds)) : Promise.resolve([]),
      userIds.length ? this.db.db.select().from(parents).where(inArray(parents.userId, userIds)) : Promise.resolve([]),
    ]);
    return {
      items: rows.map((row) => {
        const related = planItems.filter((item) => item.paymentPlanId === row.transaction.paymentPlanId);
        const paidAmount = related.reduce((sum, item) => sum + item.paidAmount, 0);
        const remaining = related.filter((item) => item.itemStatus === 'PENDING')
          .sort((a, b) => (a.dueDate?.getTime() ?? Number.MAX_SAFE_INTEGER) - (b.dueDate?.getTime() ?? Number.MAX_SAFE_INTEGER));
        const family = familyRows.find((entry) => entry.userId === row.userId && entry.isPrimaryContact)
          ?? familyRows.find((entry) => entry.userId === row.userId);
        return {
          id: row.transaction.id,
          studentName: `${row.studentFirstName} ${row.studentLastName}`,
          familyName: family ? `${family.firstName} ${family.lastName}` : '—',
          itemType: row.itemType,
          sequenceNumber: row.sequenceNumber,
          amount: row.transaction.amount,
          gatewayFeeAmount: row.transaction.gatewayFeeAmount,
          status: row.transaction.transactionStatus,
          requestedAt: row.transaction.requestedAt.toISOString(),
          verifiedAt: row.transaction.verifiedAt?.toISOString() ?? null,
          reference: row.transaction.gatewayTransactionId,
          planTotal: row.planTotal,
          planStatus: row.planStatus,
          paidAmount,
          remainingAmount: remaining.reduce((sum, item) => sum + item.amount, 0),
          prepaymentPaid: related.some((item) => item.itemType === 'PREPAYMENT' && item.itemStatus === 'PAID'),
          paidCount: related.filter((item) => item.itemType === 'INSTALLMENT' && item.itemStatus === 'PAID').length,
          remainingCount: remaining.filter((item) => item.itemType === 'INSTALLMENT').length,
          nextDueDate: remaining[0]?.dueDate?.toISOString() ?? null,
        };
      }),
      total: Number(value), page, pageSize,
    };
  }

  async getAllForAdmin() {
    const plans = await this.db.db
      .select({
        plan: paymentPlans,
        studentId: students.id,
        studentFirstName: students.firstName,
        studentLastName: students.lastName,
        userId: students.userId,
      })
      .from(paymentPlans)
      .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
      .innerJoin(
        serviceRegistrations,
        eq(serviceRegistrations.id, registrationPrices.registrationId),
      )
      .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
      .innerJoin(users, eq(users.id, students.userId))
      .where(and(eq(students.isActive, true), eq(users.accountStatus, 'ACTIVE')))
      .orderBy(desc(paymentPlans.createdAt), desc(paymentPlans.id))
      .limit(ADMIN_PAYMENT_PLAN_LIST_LIMIT);

    if (plans.length === 0) return [];

    const planIds = plans.map(({ plan }) => plan.id);
    const planContracts = await this.db.db.select({ paymentPlanId: contracts.paymentPlanId, contractStatus: contracts.contractStatus })
      .from(contracts).where(inArray(contracts.paymentPlanId, planIds));
    const items = await this.db.db
      .select()
      .from(paymentScheduleItems)
      .where(inArray(paymentScheduleItems.paymentPlanId, planIds));
    const itemIds = items.map((item) => item.id);
    const transactions =
      itemIds.length === 0
        ? []
        : await this.db.db
            .select()
            .from(paymentTransactions)
            .where(and(inArray(paymentTransactions.paymentScheduleItemId, itemIds), ne(paymentTransactions.transactionStatus, 'REVERSED')));
    const submissions =
      itemIds.length === 0
        ? []
        : await this.db.db
            .select()
            .from(offlinePaymentSubmissions)
            .where(and(inArray(offlinePaymentSubmissions.paymentScheduleItemId, itemIds), ne(offlinePaymentSubmissions.status, 'SUPERSEDED')));
    const parentRows = await this.db.db
      .select()
      .from(parents)
      .where(inArray(parents.userId, [...new Set(plans.map(({ userId }) => userId))]));
    const assignments = await this.db.db
      .select({
        studentId: transportServiceRunStudents.studentId,
        routeId: transportServiceRuns.id,
        routeName: transportServiceRuns.title,
        driverId: drivers.id,
        driverName: sql<string>`${drivers.firstName} || ' ' || ${drivers.lastName}`,
      })
      .from(transportServiceRunStudents)
      .innerJoin(transportServiceRuns, eq(transportServiceRuns.id, transportServiceRunStudents.serviceRunId))
      .innerJoin(drivers, eq(drivers.id, transportServiceRuns.driverId))
      .where(and(
        inArray(transportServiceRunStudents.studentId, plans.map(({ studentId }) => studentId)),
        eq(transportServiceRunStudents.isActive, true),
        eq(transportServiceRuns.isActive, true),
      ));

    return plans
      .map(({ plan, studentId, studentFirstName, studentLastName, userId }) => {
        const planItems = items
          .filter((item) => item.paymentPlanId === plan.id)
          .sort((a, b) => a.sequenceNumber - b.sequenceNumber);
        const prepayment = planItems.find((item) => item.itemType === 'PREPAYMENT');
        if (!prepayment) return null;
        const mapItem = (item: typeof paymentScheduleItems.$inferSelect) => {
          const itemSubmissions = submissions
            .filter(
              (submission) =>
                submission.paymentScheduleItemId === item.id && submission.status !== 'DRAFT',
            )
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          const latestSubmission = itemSubmissions[0];
          const itemTransactions = transactions
            .filter((transaction) => transaction.paymentScheduleItemId === item.id)
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          const latestTransaction = itemTransactions[0];
          const review = latestSubmission
            ? {
                id: latestSubmission.id,
                version: latestSubmission.version,
                submittedAmount: latestSubmission.submittedAmount,
                reference: latestSubmission.referenceNumber,
                submittedAt: latestSubmission.submittedAt.toISOString(),
                paidAt: latestSubmission.paidAt.toISOString(),
                payerName: latestSubmission.payerName,
                sourceCardLastFour: latestSubmission.sourceCardLastFour,
                note: latestSubmission.note,
                rejectionReason: latestSubmission.rejectionReason,
                destinationSnapshot: latestSubmission.destinationSnapshot,
                previousAttempts: itemSubmissions.length - 1,
                status:
                  latestSubmission.status === 'APPROVED'
                    ? 'تأییدشده'
                    : latestSubmission.status === 'REJECTED'
                      ? 'ردشده'
                      : 'در انتظار بررسی',
              }
            : null;
          const successfulOnlineTransaction = itemTransactions.find(
            (transaction) => transaction.paymentMethod === 'ONLINE_GATEWAY' && transaction.transactionStatus === 'SUCCEEDED',
          );
          return {
            id: item.id,
            type: item.itemType,
            sequenceNumber: item.sequenceNumber,
            amount: item.amount,
            dueDate: item.dueDate?.toISOString() ?? null,
            paidAmount: item.paidAmount,
            paidAt: item.paidAt?.toISOString() ?? null,
            paid: item.itemStatus === 'PAID',
            transaction:
              (successfulOnlineTransaction
                ? {
                    id: successfulOnlineTransaction.id,
                    version: 1,
                    submittedAmount: successfulOnlineTransaction.amount,
                    reference: successfulOnlineTransaction.gatewayTransactionId ?? '—',
                    submittedAt: (successfulOnlineTransaction.verifiedAt ?? successfulOnlineTransaction.requestedAt).toISOString(),
                    status: 'پرداخت آنلاین تأییدشده',
                  }
                : null) ?? review ??
              (latestTransaction
                ? {
                    id: latestTransaction.id,
                    version: 1,
                    submittedAmount: latestTransaction.amount,
                    reference: latestTransaction.gatewayTransactionId ?? '—',
                    submittedAt:
                      latestTransaction.verifiedAt?.toISOString() ??
                      latestTransaction.requestedAt.toISOString(),
                    status:
                      latestTransaction.transactionStatus === 'SUCCEEDED'
                        ? 'تأییدشده'
                        : latestTransaction.transactionStatus === 'FAILED'
                          ? 'ردشده'
                          : 'در انتظار بررسی',
                  }
                : null),
          };
        };
        const parent =
          parentRows.find((entry) => entry.userId === userId && entry.isPrimaryContact) ??
          parentRows.find((entry) => entry.userId === userId);
        return {
          studentId,
          planId: plan.id,
          planType: plan.planType,
          planStatus: plan.planStatus,
          planConfigured: planItems.some((item) => item.itemType === 'INSTALLMENT'),
          canEditPrepayment: prepayment.itemStatus === 'PENDING' && plan.planStatus === 'PENDING' &&
            planContracts.some((contract) => contract.paymentPlanId === plan.id && contract.contractStatus === 'GENERATED'),
          studentName: `${studentFirstName} ${studentLastName}`,
          familyName: parent ? `${parent.firstName} ${parent.lastName}` : '—',
          routes: assignments.filter((assignment) => assignment.studentId === studentId).map(({ studentId: _studentId, ...assignment }) => assignment),
          totalAmount: plan.totalAmount,
          prepayment: mapItem(prepayment),
          installments: planItems.filter((item) => item.itemType === 'INSTALLMENT').map(mapItem),
        };
      })
      .filter((account) => account !== null);
  }

  async configureInstallments(
    planId: string,
    items: { id?: string; amount: number; dueDate: string }[],
  ) {
    if (items.length > 12) {
      throw new ValidationError('Installment count must be at most 12.');
    }
    const [plan] = await this.db.db
      .select()
      .from(paymentPlans)
      .where(eq(paymentPlans.id, planId))
      .limit(1);
    if (!plan) throw new NotFoundError('Payment plan', planId);

    const errors: Record<string, string[]> = {};
    const startDay = plan.createdAt.toISOString().slice(0, 10);
    let previousDay: string | null = null;
    items.forEach((item, index) => {
      const key = `items.${index}.dueDate`;
      const messages: string[] = [];
      if (!Number.isInteger(item.amount) || item.amount <= 0) {
        errors[`items.${index}.amount`] = ['مبلغ قسط باید عددی بزرگ‌تر از صفر باشد.'];
      }
      const dueDate = new Date(item.dueDate);
      if (Number.isNaN(dueDate.getTime())) {
        messages.push('تاریخ این قسط معتبر نیست.');
      } else {
        const dueDay = dueDate.toISOString().slice(0, 10);
        if (previousDay !== null && dueDay <= previousDay) {
          messages.push('تاریخ این قسط باید پس از تاریخ قسط قبلی باشد و تکرار نشود.');
        }
        if (dueDay < startDay) {
          messages.push('تاریخ سررسید نمی‌تواند پیش از تاریخ شروع برنامه پرداخت باشد.');
        }
        previousDay = dueDay;
      }
      if (messages.length > 0) errors[key] = messages;
    });
    if (Object.keys(errors).length > 0) {
      throw new ValidationError('Installment dates are invalid.', errors);
    }

    const result = await this.db.db.transaction(async (txn) => {
      const [currentPlan] = await txn
        .select()
        .from(paymentPlans)
        .where(eq(paymentPlans.id, planId))
        .for('update');
      if (!currentPlan) throw new NotFoundError('Payment plan', planId);
      const existing = await txn
        .select()
        .from(paymentScheduleItems)
        .where(eq(paymentScheduleItems.paymentPlanId, planId));
      const prepayment = existing.find((item) => item.itemType === 'PREPAYMENT');
      if (!prepayment || prepayment.itemStatus !== 'PAID') {
        throw new ConflictError('PREPAYMENT_REQUIRED', 'Prepayment must be approved first.');
      }
      if (plan.planType === 'FULL' && items.length > 1) {
        throw new ValidationError('Full payment requires exactly one remaining payment.');
      }
      if (currentPlan.planType === 'FULL' && currentPlan.totalAmount === currentPlan.prepaymentAmount && items.length > 0) {
        throw new ConflictError('PLAN_ALREADY_PAID_IN_FULL', 'This full-payment plan has no remaining balance.');
      }
      const previous = existing.filter((item) => item.itemType === 'INSTALLMENT');
      const previousById = new Map(previous.map((item) => [item.id, item]));
      const requestedIds = items.map((item) => item.id).filter((id): id is string => Boolean(id));
      if (
        new Set(requestedIds).size !== requestedIds.length ||
        requestedIds.some((id) => !previousById.has(id))
      ) {
        throw new ValidationError(
          'Installment IDs must belong to this payment plan and be unique.',
        );
      }
      const activeIds = previous.map((item) => item.id);
      const [transactions, submissions] = activeIds.length
        ? await Promise.all([
            txn
              .select({ id: paymentTransactions.paymentScheduleItemId })
              .from(paymentTransactions)
              .where(inArray(paymentTransactions.paymentScheduleItemId, activeIds)),
            txn
              .select({ id: offlinePaymentSubmissions.paymentScheduleItemId })
              .from(offlinePaymentSubmissions)
              .where(inArray(offlinePaymentSubmissions.paymentScheduleItemId, activeIds)),
          ])
        : [[], []];
      const protectedIds = new Set([...transactions, ...submissions].map((row) => row.id));
      for (const item of previous) {
        if (item.itemStatus === 'PAID') protectedIds.add(item.id);
      }
      for (const old of previous) {
        if (!protectedIds.has(old.id) && old.itemStatus !== 'PAID') continue;
        const index = items.findIndex((item) => item.id === old.id);
        const candidate = items[index];
        if (
          !candidate ||
          candidate.amount !== old.amount ||
          index + 1 !== old.sequenceNumber ||
          new Date(candidate.dueDate).getTime() !== old.dueDate?.getTime()
        ) {
          throw new ConflictError(
            'INSTALLMENT_HAS_PAYMENT_HISTORY',
            'An installment with payment or receipt history cannot be changed or removed.',
          );
        }
      }
      const remaining = items.reduce((sum, item) => sum + item.amount, 0);
      if (remaining > 2_147_483_647 - currentPlan.prepaymentAmount) {
        throw new ValidationError('Payment plan total exceeds the allowed amount.');
      }
      const total = currentPlan.prepaymentAmount + remaining;
      const allPaid =
        items.length > 0 &&
        items.every((item) => item.id && previousById.get(item.id)?.itemStatus === 'PAID');
      const replaceable = previous.filter(
        (item) => !protectedIds.has(item.id) && item.itemStatus !== 'PAID',
      );
      if (replaceable.length)
        await txn.delete(paymentScheduleItems).where(
          inArray(
            paymentScheduleItems.id,
            replaceable.map((item) => item.id),
          ),
        );
      for (const [index, item] of items.entries()) {
        if (!item.id || !protectedIds.has(item.id)) {
          await txn.insert(paymentScheduleItems).values({
            id: generateId(),
            paymentPlanId: planId,
            itemType: 'INSTALLMENT',
            sequenceNumber: index + 1,
            amount: item.amount,
            dueDate: new Date(item.dueDate),
          });
        }
      }
      await txn
        .update(paymentPlans)
        .set({
          planType:
            currentPlan.planType === 'FULL'
              ? 'FULL'
              : items.length
                ? 'ADMIN_CONFIGURED'
                : 'PREPAYMENT_PLUS_FOUR_INSTALLMENTS',
          totalAmount: total,
          remainingInstallmentAmount: remaining,
          installmentCount: items.length,
          planStatus: allPaid ? 'COMPLETED' : 'ACTIVE',
          completedAt: allPaid ? new Date() : null,
          activatedAt: currentPlan.activatedAt ?? new Date(),
          updatedAt: new Date(),
        })
        .where(eq(paymentPlans.id, planId));
      const [owner] = await txn
        .select({ userId: students.userId })
        .from(paymentPlans)
        .innerJoin(registrationPrices, eq(registrationPrices.id, paymentPlans.registrationPriceId))
        .innerJoin(
          serviceRegistrations,
          eq(serviceRegistrations.id, registrationPrices.registrationId),
        )
        .innerJoin(students, eq(students.id, serviceRegistrations.studentId))
        .where(eq(paymentPlans.id, planId))
        .limit(1);
      if (owner && items.length) {
        await this.notifications.enqueueInTransaction(txn, {
          eventId: `PAYMENT_PLAN_READY:${planId}:${owner.userId}:${generateId()}`,
          userId: owner.userId,
          notificationType: 'PAYMENT_PLAN_READY',
          title: 'برنامه پرداخت آماده است',
          message: 'برنامه پرداخت جدید ثبت شد. لطفاً مبالغ و تاریخ‌های سررسید را بررسی کنید.',
          relatedEntityType: 'PAYMENT_PLAN',
          relatedEntityId: planId,
        });
      }
      return { planId, totalAmount: total, installmentCount: items.length };
    });
    return result;
  }
}
