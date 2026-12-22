import { BadRequestException } from '@nestjs/common';
import { checkedSettings } from './school-settings.controller';

const row = { id: 'p1', schoolId: 's1', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' };

describe('checkedSettings', () => {
  it('drops the saved row fields screens send back, and keeps the settings', async () => {
    const out = await checkedSettings('attendance', { ...row, markingWindowHours: 24, statusOptions: ['PRESENT', 'ABSENT', 'LATE'] });
    expect(out).toEqual({ markingWindowHours: 24, statusOptions: ['PRESENT', 'ABSENT', 'LATE'] });
  });

  it('drops fields only the server manages', async () => {
    const out = await checkedSettings('timetable', { maxPeriodsPerTeacherPerDay: 6, loadAlertedTeacherIds: ['made-up'] });
    expect(out).toEqual({ maxPeriodsPerTeacherPerDay: 6 });
  });

  it.each([
    ['attendance', { markingWindowHours: -50 }],
    ['attendance', { statusOptions: ['PRESNT', 'ABSENT'] }],
    ['attendance', { statusOptions: ['LATE'] }],
    ['security', { passwordMinLength: 1 }],
    ['communications', { quietHoursStart: 'banana' }],
    ['communications', { enabledChannels: ['SMS'] }],
    ['communications', { quietHoursTimezone: 'Mars/Olympus' }],
    ['finance', { paymentMethods: ['Paystack'] }],
    ['grading', { passMark: 140 }],
  ] as const)('refuses %s %j', async (section, body) => {
    await expect(checkedSettings(section, body)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts valid values, including null to clear an optional one', async () => {
    await expect(checkedSettings('communications', { quietHoursStart: '20:00', quietHoursEnd: null, quietHoursTimezone: 'Africa/Lagos', enabledChannels: ['EMAIL', 'IN_APP'] })).resolves.toEqual({
      quietHoursStart: '20:00',
      quietHoursEnd: null,
      quietHoursTimezone: 'Africa/Lagos',
      enabledChannels: ['EMAIL', 'IN_APP'],
    });
    await expect(checkedSettings('finance', { paymentMethods: ['PAYSTACK', 'BANK_TRANSFER'] })).resolves.toEqual({ paymentMethods: ['PAYSTACK', 'BANK_TRANSFER'] });
  });

  it('refuses a body that is not an object', async () => {
    await expect(checkedSettings('grading', ['x'])).rejects.toBeInstanceOf(BadRequestException);
    await expect(checkedSettings('grading', null)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps lists of objects exactly as sent (they once came back as empty arrays)', async () => {
    const formFields = [
      { key: 'firstName', label: 'First Name', required: true, visible: true },
      { key: 'email', label: "Child's email", required: false, visible: true },
    ];
    const documentRequirements = [{ key: 'birth_certificate', label: 'Birth Certificate', required: false }];
    await expect(checkedSettings('admissions', { ...row, formFields, documentRequirements, tacExpiryDays: 30 })).resolves.toEqual({ formFields, documentRequirements, tacExpiryDays: 30 });
    const principalCommentBands = [{ min: 75, comment: 'Excellent' }, { min: 0, comment: 'Weak' }];
    await expect(checkedSettings('grading', { principalCommentBands, passMark: 40 })).resolves.toEqual({ principalCommentBands, passMark: 40 });
  });

  it('refuses text where a number is expected', async () => {
    await expect(checkedSettings('attendance', { markingWindowHours: '24' })).rejects.toBeInstanceOf(BadRequestException);
  });
});
