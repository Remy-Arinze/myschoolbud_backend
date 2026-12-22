import { addDays, checkDay, lagosToday, schoolDaysUntil } from './school-days';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const term = { startDate: d('2027-01-04'), endDate: d('2027-01-29'), halfTermStart: d('2027-01-14'), halfTermEnd: d('2027-01-15') };

describe('school days', () => {
  it('opens on weekdays inside the term', () => {
    expect(checkDay('2027-01-05', term, [])).toEqual({ schoolDay: true });
  });

  it('skips weekends, half-term, holidays and days outside the term', () => {
    expect(checkDay('2027-01-09', term, [])).toEqual({ schoolDay: false, reason: 'Weekend' });
    expect(checkDay('2027-01-14', term, [])).toEqual({ schoolDay: false, reason: 'Half-term break' });
    expect(checkDay('2027-02-01', term, [])).toEqual({ schoolDay: false, reason: 'Outside the term' });
    expect(checkDay('2027-01-20', term, [{ startDate: d('2027-01-20'), endDate: d('2027-01-20'), title: 'Founders day' }])).toEqual({
      schoolDay: false,
      reason: 'Holiday: Founders day',
    });
    expect(checkDay('2027-01-05', null, [])).toEqual({ schoolDay: false, reason: 'No term covers this day' });
  });

  it('reads a term saved in Lagos time as the intended day', () => {
    // Midnight 4 January in Lagos is 23:00 on 3 January in UTC
    const lagosTerm = { startDate: new Date('2027-01-03T23:00:00.000Z'), endDate: new Date('2027-01-29T22:59:00.000Z') };
    expect(checkDay('2027-01-04', lagosTerm, [])).toEqual({ schoolDay: true });
  });

  it('lists the school days so far', () => {
    expect(schoolDaysUntil(term, [], '2027-01-08')).toEqual(['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08']);
    expect(schoolDaysUntil(term, [], '2027-01-31')).toHaveLength(18);
  });

  it('takes the Lagos date late at night', () => {
    expect(lagosToday(new Date('2027-01-04T23:30:00Z'))).toBe('2027-01-05');
    expect(addDays('2027-01-31', 1)).toBe('2027-02-01');
  });
});
