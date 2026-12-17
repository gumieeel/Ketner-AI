/** Дата пилота для администратора: `2026-12-20` → `20.12.2026` (docs/PILOTS.md). */
export function pilotDate(endsAt: string): string {
  const [year, month, day] = endsAt.split('-');
  return `${day}.${month}.${year}`;
}
