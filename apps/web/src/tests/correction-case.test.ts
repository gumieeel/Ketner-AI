import { describe, expect, it } from 'vitest';
import { LIMITS } from '@/features/builder/api';
import { correctionCaseInput, correctionCriteria } from '@/features/builder/correction-case';

describe('исправленный ответ → критерии «Проверки агента»', () => {
  it('короткий ответ — один критерий', () => {
    expect(correctionCriteria('  С 9 до 20\nкаждый день. ', 'ru')).toEqual([
      'По смыслу говорит: «С 9 до 20 каждый день.»',
    ]);
    expect(correctionCriteria('Open 9 to 8.', 'en')).toEqual([
      'Says, in substance: "Open 9 to 8."',
    ]);
  });

  it('длинный — по предложениям, каждый критерий не длиннее лимита, не больше 5', () => {
    const sentence = (n: number) => `Предложение номер ${n} ${'слово '.repeat(12).trim()}.`;
    const long = Array.from({ length: 30 }, (_, n) => sentence(n)).join(' ');
    const criteria = correctionCriteria(long, 'ru');
    expect(criteria).toHaveLength(LIMITS.criteria);
    for (const criterion of criteria) {
      expect(criterion.length).toBeLessThanOrEqual(LIMITS.criterionChars);
      expect(criterion.startsWith('По смыслу говорит: «')).toBe(true);
    }
    expect(criteria[0]).toContain('Предложение номер 0');
    expect(criteria.at(-1)!.endsWith('…»')).toBe(true);
    // Одно огромное предложение без точек режется по словам.
    const words = correctionCriteria('слово '.repeat(100), 'ru');
    expect(words.every((criterion) => criterion.length <= LIMITS.criterionChars)).toBe(true);
    expect(words.join(' ')).not.toMatch(/сло во|сл ово/);
  });

  it('вопрос клиента — не длиннее лимита вопроса', () => {
    expect(correctionCaseInput('  Работаете?  ')).toBe('Работаете?');
    expect(correctionCaseInput('я'.repeat(5000))).toHaveLength(LIMITS.caseInput);
  });
});
