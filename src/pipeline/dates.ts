// Validate the written date and clock separately. Applying the offset could change the day.
const isoDate = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/;

export function calendarDate(raw: string): string | null {
  const match = isoDate.exec(raw.trim());
  if (!match) return null;
  const [date, year, month, day] = match;
  if (+year === 0 || +month < 1 || +month > 12 || +day < 1) return null;
  const days = new Date(Date.UTC(+year, +month, 0)).getUTCDate();
  return +day <= days ? date.slice(0, 10) : null;
}
