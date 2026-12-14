import { addMonths, endDate, formatDate, localDate, shiftDays, validDate } from './domain.js';

const firstMonth = '2026-07-01';
const plans = new Map([[1, '1 Month'], [3, '3 Months'], [6, '6 Months'], [12, '1 Year']]);
const categories = ['Regular including VIP', 'Students', 'Staff'];
const ratio = (value, total) => total ? value / total : null;
const commercial = group => group === categories[0] || group === categories[1];

function groupOf(label) {
  if (['Customer', 'VIP Customer', 'Regular', 'VIP'].includes(label)) return categories[0];
  if (label === 'Student') return categories[1];
  if (label === 'Staff/Employee' || label === 'Staff') return categories[2];
  return 'Unknown';
}

function collectHistory(data, quality) {
  const people = new Map();
  for (const member of data.members) {
    const person = { periods: [], uncertain: [], passes: new Set(), visits: new Set(), usage: new Map() };
    people.set(member.id, person);
    for (const row of member.imported_history || member.source_reference?.final_history || []) {
      if (row.voided_at) continue;
      if (row.record_type === 'Day Pass' && validDate(row.start_date)) person.passes.add(row.start_date);
      if (!row.record_type || row.record_type === 'Legacy record') {
        quality.unconfirmed++;
        person.uncertain.push(row.start_date);
      }
    }
  }
  const durations = new Map((data.membership_plans || []).map(plan => [plan.id, plan.duration_months]));
  for (const row of data.memberships) {
    if (row.voided_at) continue;
    const type = row.report_record_type ?? row.source_reference?.original?.['Record Type'];
    if (['Guest', 'Day Pass', 'PT', 'PT only'].includes(type) || row.member_category_snapshot === 'Guest') continue;
    const person = people.get(row.member_id);
    const start = row.start_date;
    const end = endDate(row);
    if (!person || !validDate(start) || !validDate(end) || start > end) {
      quality.invalid++;
      if (groupOf(row.member_category_snapshot) === 'Staff' && !end) quality.undatedStaff++;
      person?.uncertain.push(start);
      continue;
    }
    const plan = Number(row.duration_months ?? row.plan_snapshot?.duration_months ?? durations.get(row.plan_id));
    person.periods.push({
      start, end, group: groupOf(row.member_category_snapshot), plan: plans.get(plan) || 'Unknown',
      legacy: type === 'Legacy membership', kind: row.transaction_kind,
    });
  }
  return people;
}

// Keep a sequence of strictly extending coverage. A duplicate or contained purchase
// cannot end coverage while an earlier, longer membership is still valid.
function timeline(person, quality) {
  const periods = [];
  person.periods.sort((a, b) => a.start.localeCompare(b.start) || b.end.localeCompare(a.end));
  for (const row of person.periods) {
    const prior = periods.at(-1);
    if (prior && row.end <= prior.end) {
      quality.contained++;
      if (row.start === prior.start) {
        prior.legacy ||= row.legacy;
        if (row.kind === 'Renew') prior.kind = 'Renew';
        if (row.end === prior.end) {
          if (prior.group !== row.group) prior.group = 'Unknown';
          if (prior.plan !== row.plan) prior.plan = 'Unknown';
        }
      }
      continue;
    }
    periods.push(row);
  }
  return periods;
}

function cohort() {
  return { renewed: 0, lost: 0, pending: 0 };
}

function monthData(start) {
  return {
    start, end: shiftDays(addMonths(start, 1), -1), newMembers: 0, unlabelled: 0, returns: 0, unresolved: 0,
    renewals: cohort(), plans: new Map([...plans.values()].map(label => [label, cohort()])),
    groups: new Map(categories.map(label => [label, cohort()])),
    active: 0, eligible: 0, composition: new Map(), missingPlan: 0,
    dates: new Set(), guests: 0, visits: 0, attending: 0, low: 0, regular: 0, outside: 0,
  };
}

function classifyHistory(person, months, today, quality) {
  const periods = person.periods;
  const first = periods[0];
  if (!first) return;
  const opening = months.get(first.start.slice(0, 7));
  if (opening && !first.legacy && commercial(first.group)) {
    if (first.kind === 'Renew' || person.uncertain.some(day => !validDate(day) || day <= first.start)) {
      quality.unclearFirst++;
    } else {
      opening.newMembers++;
      if (!first.kind) opening.unlabelled++;
    }
  }

  const expiries = new Map();
  const returns = new Set();
  for (const [index, period] of periods.entries()) {
    const next = periods[index + 1];
    const deadline = shiftDays(period.end, 7);
    const unknownBefore = limit => person.uncertain.some(day => !validDate(day) ||
      (day >= period.start && day <= limit));
    if (next && next.start > deadline && !unknownBefore(next.start) && commercial(next.group)) {
      returns.add(next.start.slice(0, 7));
    }
    const month = months.get(period.end.slice(0, 7));
    if (!month) continue;
    let outcome;
    if (next && next.start <= deadline) outcome = 'renewed';
    else if (unknownBefore(deadline)) outcome = null;
    else outcome = today <= deadline ? 'pending' : 'lost';
    if (expiries.has(month)) quality.repeated++;
    expiries.set(month, { period, outcome });
  }
  for (const key of returns) {
    const month = months.get(key);
    if (month) month.returns++;
  }
  for (const [month, { period, outcome }] of expiries) {
    const category = month.groups.get(period.group);
    if (!category || !outcome) {
      month.unresolved++;
      continue;
    }
    category[outcome]++;
    if (commercial(period.group)) {
      month.renewals[outcome]++;
      const plan = month.plans.get(period.plan);
      if (plan) plan[outcome]++;
      else month.missingPlan++;
    }
  }
}

function countAttendance(attendance, people, months, quality) {
  for (const row of attendance) {
    if (row.voided_at) continue;
    const day = row.attendance_date;
    const person = people.get(row.member_id);
    if (!validDate(day) || !person) {
      quality.badVisits++;
      continue;
    }
    const month = months.get(day.slice(0, 7));
    if (!month || person.visits.has(day)) continue;
    person.visits.add(day);
    month.dates.add(day);
    if (['Guest', 'Day Pass'].includes(row.member_category_snapshot) || person.passes.has(day)) {
      month.guests++;
    } else if (person.periods.some(period => period.start <= day && day <= period.end)) {
      month.visits++;
      const key = month.start;
      person.usage.set(key, (person.usage.get(key) || 0) + 1);
    } else {
      month.outside++;
    }
  }
}

function summarizeMonth(month, people, previousActive) {
  for (const person of people.values()) {
    const latest = person.periods.findLast(period => period.start <= month.end && period.end >= month.start);
    if (!latest) continue;
    month.eligible++;
    if (latest.end >= month.end) {
      month.active++;
      month.composition.set(latest.group, (month.composition.get(latest.group) || 0) + 1);
    }
    const days = person.usage.get(month.start) || 0;
    if (days) month.attending++;
    if (days >= 8) month.regular++;
    else if (days) month.low++;
  }
  month.growth = previousActive == null ? null : month.active - previousActive;
  const daysInMonth = Number(month.end.slice(8));
  month.missingDays = daysInMonth - month.dates.size;
  month.observed = month.dates.size > 0;
  const { renewed, lost, pending } = month.renewals;
  const classified = [...month.plans.values()].reduce((sum, item) => sum + item.renewed + item.lost + item.pending, 0);
  if (classified + month.missingPlan !== renewed + lost + pending ||
      month.attending !== month.low + month.regular || month.attending > month.eligible ||
      [...month.composition.values()].reduce((sum, n) => sum + n, 0) !== month.active) {
    throw new Error('Management totals do not reconcile for ' + month.start);
  }
}

export function managementReport(data, today = localDate()) {
  const months = new Map();
  const quality = { invalid: 0, unconfirmed: 0, contained: 0, repeated: 0, unclearFirst: 0, badVisits: 0, undatedStaff: 0 };
  for (let start = firstMonth; start.slice(0, 7) < today.slice(0, 7); start = addMonths(start, 1)) {
    months.set(start.slice(0, 7), monthData(start));
  }
  const people = collectHistory(data, quality);
  const baseline = shiftDays(firstMonth, -1);
  let juneActive = 0;
  let juneObserved = false;
  for (const person of people.values()) {
    person.periods = timeline(person, quality);
    classifyHistory(person, months, today, quality);
    if (person.periods.some(period => period.start <= baseline)) juneObserved = true;
    if (person.periods.some(period => period.start <= baseline && period.end >= baseline)) juneActive++;
  }
  countAttendance(data.attendance, people, months, quality);
  let previous = juneObserved ? juneActive : null;
  for (const month of months.values()) {
    summarizeMonth(month, people, previous);
    previous = month.active;
  }
  const datedStaff = [...people.values()].some(person => person.periods.some(row => row.group === 'Staff'));
  if (quality.undatedStaff && !datedStaff) {
    for (const month of months.values()) month.groups.delete('Staff');
  }
  return reportRows([...months.values()], quality, today, juneObserved ? juneActive : null);
}

function reportRows(months, quality, today, juneActive) {
  const rows = [];
  const heading = label => rows.push({ label, format: 'section' });
  const metric = (label, read, format = 'count') => rows.push({
    label, format, values: months.map(month => read(month) ?? 'N/A'),
  });
  const usage = (label, read, format) => metric(label, month => month.observed ? read(month) : null, format);
  function renewalRows(get, overall = false) {
    const outcome = (label, read, format) => metric(label, month => {
      const counts = get(month);
      return counts ? read(counts) : null;
    }, format);
    outcome('Expiring Members', counts => counts.renewed + counts.lost + counts.pending);
    outcome('Renewed Members', counts => counts.renewed);
    outcome('Non-Renewed Members', counts => counts.lost);
    outcome('Pending Renewals', counts => counts.pending);
    if (overall) metric('Reactivated Members', month => month.returns);
    outcome('Renewal Rate (%)', counts => ratio(counts.renewed, counts.renewed + counts.lost), 'percent');
    if (overall) outcome('Non-Renewal Rate (%)', counts => ratio(counts.lost, counts.renewed + counts.lost), 'percent');
  }
  heading('A   Membership performance  ·  commercial');
  metric('New Members', month => month.newMembers);
  renewalRows(month => month.renewals, true);
  metric('Net Member Growth', month => month.growth);
  heading('B   Renewal by previous plan  ·  commercial');
  for (const label of plans.values()) {
    rows.push({ label, format: 'group' });
    renewalRows(month => month.plans.get(label));
  }
  heading('C   Renewal by previous category');
  for (const label of categories) {
    rows.push({ label, format: 'group' });
    renewalRows(month => month.groups.get(label));
  }
  heading('D   Membership status  ·  all categories');
  metric('Total Members with Valid Membership During Month', month => month.eligible);
  metric('Month-End Active Memberships', month => month.active);
  usage('Attending Members', month => month.attending);
  usage('Non-Active Members', month => month.eligible - month.attending);
  usage('Attendance Participation Rate (%)', month => ratio(month.attending, month.eligible), 'percent');
  heading('E   Attendance performance');
  usage('Total Member Visit-Days', month => month.visits);
  usage('Average Visit-Days per Attending Member', month => ratio(month.visits, month.attending), 'decimal');
  usage('Inactive Members (0 days)', month => month.eligible - month.attending);
  usage('Low Usage Members (1–7 days)', month => month.low);
  usage('Regular Usage Members (8+ days)', month => month.regular);
  usage('Guest / Day Pass Visit-Days', month => month.guests);
  heading('F   Month-end member composition');
  for (const label of [...categories, 'Unknown']) {
    if (label === 'Unknown' && !months.some(month => month.composition.has(label))) continue;
    metric(label, month => month.composition.get(label) || 0);
    metric(label + ' (%)', month => ratio(month.composition.get(label) || 0, month.active), 'percent');
  }
  metric('Total Active Memberships', month => month.active);
  heading('Data Quality Notes');
  metric('Dates with no attendance records', month => month.missingDays);
  usage('Visits outside confirmed coverage', month => month.outside);
  metric('Unresolved expiries excluded', month => month.unresolved);
  metric('Commercial expiries without a listed plan', month => month.missingPlan);
  metric('New based on first start with no type label', month => month.unlabelled);
  const note = label => rows.push({ label, format: 'note' });
  note('As of ' + formatDate(today) + ' in Yangon. All categories and completed months since July 2026, independent of export filters.');
  note('Attendance reflects recorded days only. Gaps may include closures or missing logs. Inactive counts can be overstated in months with gaps.');
  note(quality.invalid + ' invalid or incomplete membership dates and ' + quality.unconfirmed + ' unspecified or unconfirmed legacy records excluded. ' + quality.badVisits + ' unmatched or invalid visits.');
  note(quality.contained + ' duplicate or contained periods suppressed. ' + quality.repeated + ' repeat monthly expiries resolved using the last expiry per person.');
  note(quality.unclearFirst + ' first commercial records indicate earlier or uncertain history and are excluded from New. June baseline uses surviving records (' + (juneActive ?? 'N/A') + ').');
  note('Only recorded expiry changes are visible. The system has no separate freeze history. N/A indicates unavailable data or a zero denominator.');
  heading('Metric definitions');
  note('New counts the first documented commercial membership, excluding inherited plans and first records marked Renew. Returns after day 7 count as reactivations.');
  note('Renewals extend coverage early or start by expiry + 7 days. Later returns preserve the original lapse. Pending lasts through the end of day 7.');
  note('Each rate divides its outcome by renewed plus non-renewed members. Sections A and B exclude staff except net growth, which compares all month-end totals.');
  note('Coverage includes both endpoints. Expiry uses override, recorded expiry, then calculated end. Plan and category follow the expiring record.');
  note('Participation divides attendees by members covered at any point. Each person counts once per visit date within coverage. Guest and day pass visits count separately.');
  note('Average usage divides member visit-days by attendees. Composition uses each active member’s latest covering plan at month end.');
  return { name: 'Monthly Management Report', headers: ['Monthly Management Report', ...months.map(month =>
    formatDate(month.start, { month: 'short', day: undefined }))], rows };
}
