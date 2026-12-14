import type { Activity, Locale, Semester } from './entries';

// Words about an activity shared by the activities list and an activity's own
// page, so the two describe it the same way.

const LABELS = {
  sv: {
    membersOnly: 'Endast medlemmar',
    cost: (kr: number) => `${kr} kr`,
    hours: 'tim',
    registration: { required: 'Anmälan krävs', optional: 'Anmälan möjlig' },
    noRegistration: 'Ingen anmälan',
    perSemester: 'Anmälan per termin',
    seats: (n: number) => (n === 1 ? '1 plats' : `${n} platser`),
    locale: 'sv-SE',
    free: 'Gratis',
    perTerm: (kr: number) => `${kr} kr per termin`,
    ownPrice: 'Valfritt belopp',
    enrolmentOpen: 'Anmälan öppen i appen för medlemmar',
    enrolmentClosed: 'Anmälan stängd',
  },
  en: {
    membersOnly: 'Members only',
    cost: (kr: number) => `SEK ${kr}`,
    hours: 'h',
    registration: { required: 'Registration required', optional: 'Registration optional' },
    noRegistration: 'No registration',
    perSemester: 'Enrol per term',
    seats: (n: number) => (n === 1 ? '1 seat' : `${n} seats`),
    locale: 'en-GB',
    free: 'Free',
    perTerm: (kr: number) => `SEK ${kr} per term`,
    ownPrice: 'Pay what you like',
    enrolmentOpen: 'Enrolment open in the member app',
    enrolmentClosed: 'Enrolment closed',
  },
};

/** Where an activity's page is. */
export const activityHref = (id: string, lang: Locale) =>
  lang === 'sv' ? `/aktiviteter/${id}/` : `/en/activities/${id}/`;

/** Where a workshop's page is. */
export const workshopHref = (id: string, lang: Locale) =>
  lang === 'sv' ? `/verkstader/${id}/` : `/en/workshops/${id}/`;

/** The workshop an activity or occasion is held in, when that has a page:
 * areas of interest have none, and a course says so in its own words. */
export const workshopOf = (thing: { workshop?: { id: string; name: Record<Locale, string>; kind: string } }) =>
  thing.workshop?.kind === 'workshop' ? thing.workshop : undefined;

/** Where a course's page is: beside the activities, as entry ids never clash. */
export const courseHref = activityHref;

/** Said where one would otherwise sign up: in a course one enrols in a whole
 * semester, so "no registration" for its occasions would mislead. */
export const noSignUpText = (course: unknown, lang: Locale) =>
  course ? LABELS[lang].perSemester : LABELS[lang].noRegistration;

/** 180 → "3 tim", 90 → "1 tim 30 min". */
export function duration(minutes: number, lang: Locale): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} ${LABELS[lang].hours}` : '', m ? `${m} min` : ''].filter(Boolean).join(' ');
}

/** Category · place · duration · members only · cost, whichever it has. */
export function activityMeta(
  activity: Activity,
  lang: Locale,
  /** Leave out the workshop's name, where it is said with a link instead. */
  { workshop = true } = {}
): string[] {
  const t = LABELS[lang];
  return [
    activity.category?.[lang],
    activity.place?.[lang] ?? (workshop ? activity.workshop?.name[lang] : undefined),
    activity.durationMinutes ? duration(activity.durationMinutes, lang) : undefined,
    activity.membersOnly ? t.membersOnly : undefined,
    activity.cost !== undefined ? t.cost(activity.cost) : undefined,
  ].filter((part): part is string => Boolean(part));
}

/** "Anmälan krävs · 8 platser", or "Ingen anmälan": said outright, as
 * silence left people asking whether they could sign up for an open house.
 * In a course, "Anmälan per termin" instead. */
export function activitySignUp(activity: Activity, lang: Locale): string[] {
  const t = LABELS[lang];
  if (activity.registration === 'none') return [noSignUpText(activity.course, lang)];
  return [
    t.registration[activity.registration],
    activity.seats !== undefined ? t.seats(activity.seats) : undefined,
  ].filter((part): part is string => Boolean(part));
}

/** "1 sep – 16 dec 2026", or with both years when it spans a new year. */
export function semesterDates(semester: Semester, lang: Locale): string {
  // Plain days: read at noon UTC so no time zone moves them.
  const start = new Date(`${semester.start}T12:00:00Z`);
  const end = new Date(`${semester.end}T12:00:00Z`);
  const sameYear = start.getUTCFullYear() === end.getUTCFullYear();
  const fmt = (year: boolean) =>
    new Intl.DateTimeFormat(LABELS[lang].locale, {
      timeZone: 'UTC',
      day: 'numeric',
      month: 'short',
      year: year ? 'numeric' : undefined,
    });
  return `${fmt(!sameYear).format(start)} – ${fmt(true).format(end)}`;
}

/** "300 kr per termin", "Gratis", or the buyer's own amount. */
export function semesterPrice(semester: Semester, lang: Locale): string {
  const t = LABELS[lang];
  if (semester.price === undefined) return t.ownPrice;
  return semester.price === 0 ? t.free : t.perTerm(semester.price);
}

export const semesterEnrolment = (semester: Semester, lang: Locale) =>
  semester.enrolmentOpen ? LABELS[lang].enrolmentOpen : LABELS[lang].enrolmentClosed;

/** "Höstterminen 2026 · 300 kr per termin · Anmälan öppen i appen för medlemmar". */
export const semesterSummary = (semester: Semester, lang: Locale) =>
  [semester.name[lang], semesterPrice(semester, lang), semesterEnrolment(semester, lang)].join(' · ');

/** The description as one line of plain text, for a listing that clamps it. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
