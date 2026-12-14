import { strToU8, zipSync } from 'fflate';
import { ageOn, categoryLabel, endDate, formatDate, localDate, membershipStatus, shiftDays, validDate } from './domain.js';
import { bodyFatPercent, kgToLb } from './bodyMeasurements.js';
import { monthlyMembershipActivity } from './insights.js';
import { managementReport } from './managementReport.js';

const xml = value => Array.from(String(value ?? '')).filter(char => char.codePointAt(0) >= 32 || ['\t', '\n', '\r'].includes(char)).join('').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const column = index => { let result = ''; for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) result = String.fromCharCode(65 + (n - 1) % 26) + result; return result; };
const date = value => validDate(value) ? { date: value } : '';

function uniqueRecords(rows, name) {
  const records=new Map();
  for (const row of rows) {
    if (!row.id) throw new Error(`Cannot export ${name}: a record has no stable ID.`);
    const previous=records.get(row.id);
    if (previous && JSON.stringify(previous)!==JSON.stringify(row)) throw new Error(`Cannot export ${name}: conflicting copies of record ${row.id}. Refresh and retry.`);
    records.set(row.id,row);
  }
  return [...records.values()];
}

function saleSheet(data, memberMap, memberships, purchases, { start, end, matchesCategory }) {
  const membershipMap = new Map(memberships.map(row => [row.id, row]));
  const rows = [];
  const included = row => !row.voided_at && validDate(row.start_date) &&
    (!start || (row.start_date >= start && row.start_date <= end));

  function add(record, type, membership, details) {
    const person = memberMap.get(record.member_id);
    const label = membership?.member_category_snapshot || (person && categoryLabel(data, person));
    if (!matchesCategory(label)) return;
    if (!person) throw new Error(`Cannot export sale ${record.id}: member profile is missing. Refresh and retry.`);
    rows.push([date(record.start_date), type, person.member_code, person.full_name, label, ...details, record.id]);
  }

  for (const row of memberships.filter(included)) {
    add(row, 'Membership', row, [row.transaction_kind || '', row.package_snapshot?.label || '',
      row.plan_snapshot?.label || '', '', row.discount_snapshot?.label || '', row.voucher_reference || '']);
  }
  for (const row of purchases.filter(included)) {
    const membership = membershipMap.get(row.membership_id);
    if (row.membership_id && (!membership || membership.member_id !== row.member_id)) {
      throw new Error(`Cannot export PT sale ${row.id}: its linked membership is missing or belongs to another member.`);
    }
    // A live add-on shares its parent purchase voucher. Imported standalone PT has its own source voucher.
    const voucher = row.voucher_reference || (row.record_origin !== 'import' && membership?.voucher_reference) || '';
    add(row, 'PT', membership, ['', '', '', row.sessions ?? '', '', voucher]);
  }
  rows.sort((a, b) => a[0].date.localeCompare(b[0].date) || a[2].localeCompare(b[2]) ||
    a[1].localeCompare(b[1]) || a.at(-1).localeCompare(b.at(-1)));
  return { name: 'Sale', headers: ['Start date', 'Sale type', 'Member ID', 'Name', 'Category', 'New / Renew',
    'Package', 'Plan', 'PT sessions', 'Discount', 'Voucher No.', 'Record ID'], widths: [14, 14, 13, 26, 18, 14, 22, 14, 13, 19, 18, 40], rows };
}

function cell(value, row, col, style = 0) {
  const ref = `${column(col)}${row}`;
  if (value && typeof value === 'object' && value.formula) return `<c r="${ref}" s="${style}"><f>${xml(value.formula)}</f><v>${value.value}</v></c>`;
  if (value && typeof value === 'object' && value.date) {
    const serial = (Date.parse(`${value.date}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86400000;
    return `<c r="${ref}" s="${style === 2 ? 4 : 3}"><v>${serial}</v></c>`;
  }
  if (typeof value === 'number') return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
  return `<c r="${ref}" t="inlineStr" s="${style === 0 ? 9 : style === 2 ? 10 : style}"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
}

export function exportTables(data, { start = '', end = '', category = 'all' } = {}) {
  const filtered = Boolean(start && end);
  if ((start || end) && (!filtered || !validDate(start) || !validDate(end) || start>end)) throw new Error('Choose a valid export period with both start and end dates.');
  const selectedLabel = data.member_categories.find(c => c.id === category)?.label;
  const allMembers=uniqueRecords(data.members,'members');
  const memberMap=new Map(allMembers.map(member=>[member.id,member]));
  const seen = new Set();
  const attendance = data.attendance.filter(a => !a.voided_at && (category === 'all' || (category === 'staff' ? ['Staff', 'Staff/Employee'].includes(a.member_category_snapshot) : a.member_category_snapshot === selectedLabel)) && (!filtered || (a.attendance_date >= start && a.attendance_date <= end))).sort((a, b) => (a.checked_in_at || a.attendance_date).localeCompare(b.checked_in_at || b.attendance_date)).filter(a => {
    const key = `${a.member_id}/${a.attendance_date}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  for (const visit of attendance) {
    if (!memberMap.has(visit.member_id) || !validDate(visit.attendance_date)) throw new Error('Cannot export attendance: a selected visit has a missing member or invalid date. Refresh and review the source record.');
  }
  const ids = new Set(attendance.map(a => a.member_id));
  // Attendance remains independent of paid membership eligibility, including guests.
  const guestVisitorsOnly = filtered && category === 'guest';
  const includesPerson = row => !guestVisitorsOnly || ids.has(row.member_id);
  const attendanceMembers = allMembers.filter(m => ids.has(m.id) || (!guestVisitorsOnly && (category === 'all' || m.category_id === category)));
  const attendanceMemberIds = new Set(attendanceMembers.map(m=>m.id));
  const reviews=[];
  const normalizeCategory=value=>value==='Staff'?'Staff/Employee':value;
  const allMemberships = uniqueRecords(data.memberships.filter(includesPerson),'memberships');
  const allTraining = uniqueRecords((data.training_purchases || []).filter(includesPerson),'PT purchases');
  const matchesCategory = label => category === 'all' || normalizeCategory(label) === normalizeCategory(selectedLabel);
  const membershipMatchesCategory = row => {
    const person = memberMap.get(row.member_id);
    return matchesCategory(row.member_category_snapshot || (person && categoryLabel(data, person)));
  };
  const memberships = allMemberships.filter(m=>{
    if (m.voided_at) return false;
    const person=memberMap.get(m.member_id);
    if (filtered ? !membershipMatchesCategory(m) : !attendanceMemberIds.has(m.member_id)) return false;
    if (filtered) {
      const from=m.start_date, through=endDate(m);
      if (validDate(from) && validDate(through) && from>through) {
        reviews.push(['Membership review',`${person?.member_code || m.member_id} / ${m.id}: Excluded because membership end precedes its start.`]);
        return false;
      }
      if ((validDate(through) && through<start) || (validDate(from) && from>end)) return false;
      if (!validDate(from) || !validDate(through)) {
        reviews.push(['Membership review',`${person?.member_code || m.member_id} / ${m.id}: Excluded because start/end date is missing or invalid; period eligibility cannot be confirmed.`]);
        return false;
      }
    }
    if (!person) throw new Error(`Cannot export membership ${m.id}: member profile is missing. Refresh and retry.`);
    return true;
  });
  const memberIds=new Set(memberships.map(m=>m.member_id));
  const members=filtered && !guestVisitorsOnly ? allMembers.filter(m=>memberIds.has(m.id)) : attendanceMembers;
  const training = allTraining.filter(t => !t.voided_at && attendanceMemberIds.has(t.member_id));
  const sales = saleSheet(data, memberMap, allMemberships, allTraining, { start, end, matchesCategory });
  const scope = guestVisitorsOnly ? `Guests with a recorded Guest visit from ${formatDate(start)} to ${formatDate(end)} (Myanmar), inclusive. Members includes visitors without a paid plan. All sheets use this visitor list.` : filtered ? `Membership eligibility: ${formatDate(start)} to ${formatDate(end)} (Myanmar), inclusive. Members have at least one nonvoided membership overlapping this period; Memberships contains only those overlapping records.` : 'All members and history, including archived profiles.';
  const today = localDate();
  const statusDate=filtered ? end : today;
  const dates = attendance.map(a=>a.attendance_date).sort();
  const rangeStart = filtered ? start : dates[0] || today;
  const rangeEnd = filtered ? end : dates.at(-1) || today;
  const days = Math.round((Date.parse(rangeEnd)-Date.parse(rangeStart))/86400000)+1;
  if (!validDate(rangeStart) || !validDate(rangeEnd) || days<1 || days>366) throw new Error('Choose an export period of 1–366 days.');
  const monthly = monthlyMembershipActivity(allMemberships.filter(membershipMatchesCategory),
    start || sales.rows[0]?.[0].date || rangeStart, end || sales.rows.at(-1)?.[0].date || rangeEnd);
  const columns = Array.from({length:days},(_,i)=>shiftDays(rangeStart,i));
  const present = new Set(attendance.map(a=>`${a.member_id}/${a.attendance_date}`));
  const visitCategory = value => value?.trim() === 'Staff' ? 'Staff/Employee' : value?.trim() || 'Not recorded';
  const dailyCategories = [...new Set([...data.member_categories.map(row=>visitCategory(row.label)), ...attendance.map(row=>visitCategory(row.member_category_snapshot))])];
  if (!dailyCategories.length) dailyCategories.push('Not recorded');
  const dailyCounts = new Map(columns.map(day=>[day,new Map()]));
  for (const visit of attendance) {
    const counts=dailyCounts.get(visit.attendance_date), label=visitCategory(visit.member_category_snapshot);
    counts.set(label,(counts.get(label) || 0)+1);
  }
  const dailyRows=columns.map((day,index)=>{
    const counts=dailyCategories.map(label=>dailyCounts.get(day).get(label) || 0);
    return [date(day),{formula:`SUM(C${index+2}:${column(dailyCategories.length+1)}${index+2})`,value:counts.reduce((sum,count)=>sum+count,0)},...counts];
  });
  const measurementMembers=new Map(allMembers.filter(m=>guestVisitorsOnly ? ids.has(m.id) : category==='all' || m.category_id===category).map(m=>[m.id,m]));
  const measurements=(data.body_measurements || []).filter(row=>!row.deleted_at && measurementMembers.has(row.member_id)
    && (!filtered || (row.measurement_month.slice(0,7)>=start.slice(0,7) && row.measurement_month.slice(0,7)<=end.slice(0,7))))
    .sort((a,b)=>a.measurement_month.localeCompare(b.measurement_month) || measurementMembers.get(a.member_id).member_code.localeCompare(measurementMembers.get(b.member_id).member_code));
  return [
    { name: 'Read me', headers: ['Report', 'Details'], rows: [
      ['The Community Fitness', 'Member and attendance report'], ['Scope', scope], ['Attendance category', category === 'all' ? 'All categories' : selectedLabel || category], ['Exported on', date(today)],
      ['Timezone', 'Myanmar (Asia/Rangoon)'], ['Members', members.length], ['Memberships', memberships.length], ['Attendance', attendance.length], ['PT purchases', training.length],
      ['Notes', 'Attendance cells show 1 for a recorded visit and display zero as blank.'],
      ['Dates and status', `Membership status and member age are as of ${formatDate(statusDate)}${filtered?' (period end)':' (export date)'}. Membership end uses override, then source expiry, then calculated expiry. Original start/end dates are not clipped to the report period. Training status remains as of export date.`],
      ['Attendance calendar', 'All member categories use calendar months, from the 1st to the last day. Attendance sheet lists each actual visit once.'],
      ['Voucher No.', 'Memberships lists each saved membership voucher. A voucher may cover multiple people and is not a unique member ID. Blank means not recorded.'],
      ['Body measurements', 'Recorded months only, including archived members. Includes each month touched by the selected date range and uses current member category. Deleted entries and unmeasured members are excluded. Weight, fat mass and skeletal muscle are lb; body fat % = fat mass / weight * 100. Converted values retain precision and display two decimals.'],
      ['Daily attendance', 'One row per Myanmar date in the selected period, respecting the attendance category filter. Each person counts once per day; voided visits are excluded. Category is the recorded category at visit, not the current profile. Staff and Staff/Employee are combined; missing categories appear as Not recorded. Zero means no matching recorded visits, not proof of absence. Daily totals sum the category counts.'],
      ['Membership selection', 'Start <= period end AND effective end >= period start. Includes earlier purchases, expiry within the period and currently archived profiles whose membership covered the period. Excludes voids, expired-before-period and starts-after-period. Category filter uses membership category snapshot, falling back to current member category only when missing.'],
      ['Record identity', 'Members has one row per stable member ID. Memberships has one row per saved membership ID; distinct renewals/packages for the same person remain separate. Names, phone numbers and shared vouchers never merge people or purchases.'],
      ['Sale', `${sales.rows.length} purchase lines. Each membership and PT purchase uses its own recorded start date, including both period boundaries. Expiry and data-entry dates do not determine inclusion. Each row identifies one purchase. PT uses the linked membership category when available, otherwise the current member category. Unrecorded details are blank.`],
      ['Monthly New and Renew', 'Counts distinct members by membership start date and recorded purchase type. A person with both types counts once in each column that month. Partial months use only the selected dates.'],
      ['Unconfirmed membership dates', `${reviews.length} records excluded from the selected-period member/membership population for date review. See review entries below; no missing dates were inferred.`],
      ['Other sheet populations', 'Attendance and Daily attendance retain recorded visits independently of paid membership, including guests. Training retains its existing history scope. Body measurements retains its monthly scope. Their populations need not equal the eligible Members sheet.'],
      ...reviews,
    ] },
    { name: 'Members', headers: ['Member ID', 'Name', 'Category', 'Phone', 'Age', 'Student ID', 'Remark'],
      rows: members.map(m => [m.member_code, m.full_name, categoryLabel(data, m), m.contact_phone, ageOn(m.date_of_birth, statusDate) ?? '', m.student_id, m.remark]) },
    { name: 'Memberships', headers: ['Member ID', 'Name', 'Package', 'Plan', 'Discount', 'Start date', 'End date', filtered ? 'Status at period end' : 'Status', 'Voucher No.', 'Remark'],
      rows: memberships.map(m => [memberMap.get(m.member_id)?.member_code, memberMap.get(m.member_id)?.full_name, m.package_snapshot?.label || 'Not recorded', m.plan_snapshot?.label || 'Not recorded', m.discount_snapshot?.label || (m.plan_snapshot ? 'None' : 'Not recorded'), date(m.start_date), date(endDate(m)), membershipStatus(m, statusDate), m.voucher_reference || '', m.remark]) },
    { name: 'Attendance', headers: ['Member ID', 'Name', 'Category', ...columns],
      rows: attendanceMembers.map(m => [m.member_code, m.full_name, categoryLabel(data,m), ...columns.map(day=>present.has(`${m.id}/${day}`) ? 1 : 0)]) },
    { name: 'Training', headers: ['Member ID', 'Name', 'PT sessions', 'Start date', 'End date', 'Status'],
      rows: training.map(t => [memberMap.get(t.member_id)?.member_code, memberMap.get(t.member_id)?.full_name, t.sessions, date(t.start_date), date(t.end_date), membershipStatus({ start_date: t.start_date, calculated_end_date: t.end_date }, today)]) },
    { name: 'Body measurements', headers: ['Member ID','Name','Category','Month','Weight (lb)','Fat mass (lb)','Skeletal muscle (lb)','Body fat (%)'],
      rows:measurements.map((row,index)=>{const member=measurementMembers.get(row.member_id);return [member.member_code,member.full_name,categoryLabel(data,member),`${row.measurement_month.slice(5,7)}/${row.measurement_month.slice(0,4)}`,kgToLb(row.weight_kg),kgToLb(row.fat_mass_kg),kgToLb(row.skeletal_muscle_kg),{formula:`ROUND(F${index+2}/E${index+2}*100,2)`,value:bodyFatPercent(row.fat_mass_kg,row.weight_kg)}];}) },
    { name:'Daily attendance', headers:['Date','Total attendees',...dailyCategories], rows:dailyRows },
    sales,
    { name: 'Monthly New and Renew', headers: ['Month', 'New members', 'Renewed members'],
      rows: monthly.map(row => [row.month, row.New, row.Renew]) },
    managementReport(data, today),
  ];
}

function workbookStyles() {
  const font = (color, bold = false) => `<font>${bold ? '<b/>' : ''}<sz val="11"/><name val="Arial"/><color rgb="${color}"/></font>`;
  const fill = color => `<fill><patternFill patternType="solid"><fgColor rgb="${color}"/><bgColor indexed="64"/></patternFill></fill>`;
  const style = (fontId, fillId, numFmtId = 0, centered = false) => `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="center"${centered ? ' horizontal="center"' : ''} wrapText="1"/></xf>`;
  return `<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <numFmts count="3"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="0;-0;;@"/><numFmt numFmtId="166" formatCode="0.00&quot;%&quot;"/></numFmts>
    <fonts count="3">${font('FF222222')}${font('FFFFFFFF',true)}${font('FFC8102E',true)}</fonts>
    <fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fill('FF242424')}${fill('FFD9D9D9')}${fill('FFFCEFF1')}</fills>
    <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
    <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
    <cellXfs count="21">${style(0,0)}${style(1,2,0,true)}${style(0,3)}${style(0,0,164,true)}${style(0,3,164,true)}${style(2,4,165,true)}${style(0,0,165,true)}${style(0,3,165,true)}${style(1,2,1,true)}${style(0,0,49)}${style(0,3,49)}${style(0,0,2,true)}${style(0,3,2,true)}${style(0,0,166,true)}${style(0,3,166,true)}${style(0,0,1,true)}${style(0,3,1,true)}${style(1,2)}${style(2,4)}${style(0,0,10,true)}${style(0,3,10,true)}</cellXfs>
    <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}

function managementXml(table) {
  const last = column(table.headers.length - 1);
  const merges = [];
  const header = table.headers.map((value, index) => cell(value, 1, index, index ? 1 : 17)).join('');
  const rows = table.rows.map(({ label, values, format }, index) => {
    const row = index + 2;
    if (!values) {
      if (last !== 'A') merges.push(`<mergeCell ref="A${row}:${last}${row}"/>`);
      const style = { section: 17, group: 18, note: 9 }[format];
      const height = format === 'note' ? 18 * Math.ceil(label.length / Math.min(118, 48 + 12 * (table.headers.length - 1))) + 12 : 26;
      return `<row r="${row}" ht="${height}" customHeight="1">${cell(label, row, 0, style)}</row>`;
    }
    const band = index % 2;
    const style = { count: 15, percent: 19, decimal: 11 }[format] + band;
    const cells = values.map((value, col) => cell(value, row, col + 1, style)).join('');
    return `<row r="${row}" ht="24" customHeight="1">${cell(label, row, 0, band * 2)}${cells}</row>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetViews><sheetView workbookViewId="0" showGridLines="0">
        <pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/>
      </sheetView></sheetViews>
      <cols><col min="1" max="1" width="58" customWidth="1"/>
        <col min="2" max="${Math.max(2, table.headers.length)}" width="16" customWidth="1"/></cols>
      <sheetData><row r="1" ht="34" customHeight="1">${header}</row>${rows.join('')}</sheetData>
      ${merges.length ? `<mergeCells count="${merges.length}">${merges.join('')}</mergeCells>` : ''}
    </worksheet>`;
}

export function createPrototypeWorkbook(data, scope) {
  const tables = exportTables(data, scope);
  const files = {};
  const add = (path, value) => { files[path] = strToU8(value); };
  add('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${tables.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
  add('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  add('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${tables.map((t, i) => `<sheet name="${xml(t.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`);
  add('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${tables.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${tables.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
  add('xl/styles.xml', workbookStyles());
  tables.forEach((table, i) => {
    if (table.name === 'Monthly Management Report') {
      add(`xl/worksheets/sheet${i + 1}.xml`, managementXml(table));
      return;
    }
    const matrix = table.name === 'Attendance';
    const headerRow = matrix ? 2 : 1;
    const merges = [];
    const monthCells = [];
    if (matrix) {
      monthCells.push(cell('Member details', 1, 0, 1));
      merges.push('A1:C1');
      for (let c = 3; c < table.headers.length;) {
        const month = table.headers[c].slice(0, 7);
        let last = c;
        while (last + 1 < table.headers.length && table.headers[last + 1].startsWith(month)) last++;
        const label = new Intl.DateTimeFormat('en-GB', { month:'long', year:'numeric', timeZone:'UTC' }).format(new Date(month + '-01T00:00:00Z'));
        monthCells.push(cell(label, 1, c, 1));
        if (last > c) merges.push(column(c) + '1:' + column(last) + '1');
        c = last + 1;
      }
    }
    const rows = [
      ...(matrix ? ['<row r="1" ht="30" customHeight="1">' + monthCells.join('') + '</row>'] : []),
      '<row r="' + headerRow + '" ht="' + (['Daily attendance','Memberships'].includes(table.name) ? 42 : 32) + '" customHeight="1">' + table.headers.map((v,c)=>cell(matrix && c >= 3 ? Number(v.slice(8)) : v,headerRow,c,matrix && c >= 3 ? 8 : 1)).join('') + '</row>',
      ...table.rows.map((row,r)=>'<row r="' + (r + headerRow + 1) + '" ht="' + Math.max(28,...row.map(v=>Math.ceil(String(typeof v === 'object' ? '' : v ?? '').length/(table.name==='Read me'?90:38))*17)) + '" customHeight="1">' + row.map((v,c)=>cell(v,r+headerRow+1,c,matrix && c>=3 ? v===1 ? 5 : r%2 ? 6 : 7 : table.name==='Daily attendance' && c>=1 ? 15+(r%2 ? 0 : 1) : table.name==='Body measurements' && c>=4 ? (c===7 ? 13 : 11)+(r%2 ? 0 : 1) : r%2 ? 0 : 2)).join('') + '</row>')
    ];
    const pane = matrix ? 'xSplit="3" ySplit="2" topLeftCell="D3" activePane="bottomRight"' : ['Body measurements','Sale'].includes(table.name) ? 'xSplit="3" ySplit="1" topLeftCell="D2" activePane="bottomRight"' : table.name==='Daily attendance' ? 'xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight"' : 'ySplit="1" topLeftCell="A2" activePane="bottomLeft"';
    const cols = table.headers.map((h,c)=>'<col min="' + (c+1) + '" max="' + (c+1) + '" width="' + (table.widths?.[c] ?? (matrix && c>=3 ? 6 : table.name==='Read me' ? c===1 ? 100 : 30 : h==='Remark' ? 42 : h==='Name' ? 26 : h==='Package' ? 24 : /Category|Discount/.test(h) ? 22 : 18)) + '" customWidth="1"/>').join('');
    add('xl/worksheets/sheet' + (i+1) + '.xml', '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ' + pane + ' state="frozen"/></sheetView></sheetViews><cols>' + cols + '</cols><sheetData>' + rows.join('') + '</sheetData><autoFilter ref="A' + headerRow + ':' + column(table.headers.length-1) + (table.rows.length+headerRow) + '"/>' + (merges.length ? '<mergeCells count="' + merges.length + '">' + merges.map(ref=>'<mergeCell ref="' + ref + '"/>').join('') + '</mergeCells>' : '') + '</worksheet>');
  });
  return zipSync(files, { level: 6 });
}

export function downloadPrototypeWorkbook(data, scope) {
  const bytes = createPrototypeWorkbook(data, scope);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const link = document.createElement('a');
  link.href = url; link.download = `community-fitness-${scope?.start || 'all'}-${scope?.end || localDate()}.xlsx`;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
