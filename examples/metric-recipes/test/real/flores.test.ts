// Offline construction tests. The committed FLORES sample also runs through both fake-model CLIs.
import { describe, expect, it } from 'vitest';
import {
  FLORES,
  floresCandidates,
  floresConverter,
  floresFixture,
  floresRows,
  LANGUAGE_PAIRS,
  LANGUAGES,
  type Parsed,
} from '../../real/flores.ts';
import { buildFixture } from '../../real/shared/fixture.ts';
import { MAX_EVIDENCE_BYTES } from '../../real/shared/selection.ts';

type Texts = Parameters<typeof floresRows>[0];
const TEXT: Texts = {
  eng_Latn: 'The river is wide.',
  fra_Latn: 'La rivière est large.',
  deu_Latn: 'Der Fluss ist breit.',
  spa_Latn: 'El río es ancho.',
};
const HEADER = 'URL\tdomain\ttopic\thas_image\thas_hyperlink';

function table(articles: readonly string[]) {
  return {
    texts: Object.fromEntries(
      LANGUAGES.map((language) => [
        language,
        `${articles.map((_, at) => `${TEXT[language]} ${at + 1}`).join('\n')}\n`,
      ]),
    ) as Texts,
    metadata: `${HEADER}\n${articles.map((article) => `${article}\twikipedia\ttest\tno\tno`).join('\n')}\n`,
  };
}

function source(split: 'dev' | 'devtest'): Parsed {
  const articles = Array.from(
    { length: 320 },
    (_, at) => `https://example.org/${split}/${at}`,
  ).flatMap((article) => [article, article, article]);
  const { texts, metadata } = table(articles);
  return floresRows(texts, metadata, split);
}

const DEV = source('dev');
const DEVTEST = source('devtest');

describe('FLORES parallel sentences', () => {
  it('aligns one-based sentence IDs and article URLs across the four language files', () => {
    const { texts, metadata } = table(['https://example.org/a', 'https://example.org/a']);
    const parsed = floresRows(texts, metadata, 'dev');
    expect(parsed).toMatchObject({ sourceRows: 2, retainedRows: 2, articles: 1 });
    expect(parsed.rows.map(({ id, article }) => [id, article])).toEqual([
      [1, 'https://example.org/a'],
      [2, 'https://example.org/a'],
    ]);
    expect(parsed.rows[1]?.texts).toEqual(
      Object.fromEntries(LANGUAGES.map((language) => [language, `${TEXT[language]} 2`])),
    );
    expect(() => floresRows({ ...texts, fra_Latn: 'one\n' }, metadata, 'dev')).toThrow(
      'row counts differ',
    );
    expect(() => floresRows(texts, metadata.replace('URL', 'article'), 'dev')).toThrow(
      'URL column',
    );
    expect(() => floresRows(texts, metadata.replace('https://example.org/a', ''), 'dev')).toThrow(
      'no article URL',
    );
  });

  it.each(LANGUAGES)('drops a parallel row with blank, quoted or oversized %s text', (language) => {
    const articles = Array.from({ length: 7 }, () => 'https://example.org/a');
    articles.push('https://example.org/singleton');
    const { texts, metadata } = table(articles);
    const lines = texts[language].trimEnd().split('\n');
    lines[2] = ' ';
    lines[3] = 'A "quoted" sentence.';
    lines[4] = 'Une « citation ».';
    lines[5] = 'Eine „Zitat“.';
    lines[6] = 'é'.repeat(MAX_EVIDENCE_BYTES / 2 + 1);
    const parsed = floresRows({ ...texts, [language]: `${lines.join('\n')}\n` }, metadata, 'dev');
    expect(parsed).toMatchObject({ sourceRows: 8, retainedRows: 3, articles: 1 });
    expect(parsed.dropped).toEqual({ blank: 1, quoted: 3, tooLong: 1, singleSentence: 1 });
    expect(parsed.rows.map(({ id }) => id)).toEqual([1, 2]);
  });

  it.each(['"', '“', '”', '„', '‟', '«', '»'])('drops each double quotation mark %s', (quote) => {
    const { texts, metadata } = table(Array.from({ length: 3 }, () => 'https://example.org/a'));
    const parsed = floresRows(
      { ...texts, fra_Latn: `${TEXT.fra_Latn}\n${TEXT.fra_Latn}\n${quote}citation\n` },
      metadata,
      'dev',
    );
    expect(parsed.dropped.quoted).toBe(1);
    expect(parsed.rows).toHaveLength(2);
  });

  it('constructs different sentence rows, labels their designated codes, and caps articles across pairs', () => {
    const candidates = floresCandidates(DEV.rows);
    expect(candidates).toHaveLength(640);
    const byArticleAndLabel = new Set<string>();
    for (const { group, value } of candidates) {
      expect(value.request.id).not.toBe(value.answer.id);
      expect(value.request.article).toBe(value.answer.article);
      expect(value.label).toBe(
        value.requestLanguage === value.answerLanguage ? 'matches_user' : 'mismatch',
      );
      expect(byArticleAndLabel.has(`${group}|${value.label}`)).toBe(false);
      byArticleAndLabel.add(`${group}|${value.label}`);
    }
    expect(floresCandidates([...DEV.rows].reverse())).toEqual(candidates);
  });

  it.each(LANGUAGES.flatMap((language) => [0, 1].map((extra) => ({ language, extra }))))(
    'checks combined $language request and answer UTF-8 bytes at the limit plus $extra byte',
    ({ language, extra }) => {
      const longText = 'é'.repeat(MAX_EVIDENCE_BYTES / 4);
      // Enough articles let every valid directed pair survive the per-article label cap.
      const rows = Array.from({ length: 320 }, (_, article) =>
        DEV.rows.slice(0, 2).map((row, at) => ({
          ...row,
          id: article * 2 + at + 1,
          article: `https://example.org/boundary/${article}`,
          texts: { ...TEXT, [language]: `${longText}${'x'.repeat(at * extra)}` },
        })),
      ).flat();
      const pairs = LANGUAGE_PAIRS.flatMap(([a, b]) => [
        `${a}/${a}`,
        `${a}/${b}`,
        `${b}/${a}`,
        `${b}/${b}`,
      ]);
      const expected = new Set(
        pairs.filter((pair) => extra === 0 || pair !== `${language}/${language}`),
      );
      const candidates = floresCandidates(rows);
      expect(
        new Set(candidates.map(({ value }) => `${value.requestLanguage}/${value.answerLanguage}`)),
      ).toEqual(expected);
    },
  );
});

describe('FLORES fixture', () => {
  const spec = floresFixture(DEV, DEVTEST, 'Classify the language only.');

  it('covers four pairs, passes the real fixture check, and ignores input row order', async () => {
    expect(LANGUAGE_PAIRS).toHaveLength(4);
    expect(LANGUAGE_PAIRS.filter((pair) => pair.join('/') !== 'eng_Latn/fra_Latn')).toHaveLength(3);
    const built = await buildFixture(floresConverter, spec);
    expect(built.fixture.real).toBe(true);
    expect(spec.cases).toHaveLength(240);
    expect(spec.rules).toMatchObject({
      constructed: true,
      perLabel: { development: 24, holdout: 96 },
    });
    expect(floresFixture({ ...DEV, rows: [...DEV.rows].reverse() }, DEVTEST, spec.rubric)).toEqual(
      spec,
    );
  });

  it.each(['development', 'holdout'] as const)(
    'balances every directed pair and label in %s',
    (split) => {
      const counts: Record<string, number> = {};
      const answerLanguages: Record<string, number> = {};
      const cases = spec.cases.filter((item) => item.split === split);
      for (const item of cases) {
        const key = `${item.label}|${item.evalCase.metadata?.['direction']}`;
        counts[key] = (counts[key] ?? 0) + 1;
        const answer = `${item.label}|${item.evalCase.metadata?.['answerLanguage']}`;
        answerLanguages[answer] = (answerLanguages[answer] ?? 0) + 1;
      }
      const labels = ['matches_user', 'mismatch'];
      const perDirection = split === 'development' ? 3 : 12;
      expect(counts).toEqual(
        Object.fromEntries(
          LANGUAGE_PAIRS.flatMap(([a, b]) =>
            [`${a}/${b}`, `${b}/${a}`].flatMap((direction) =>
              labels.map((label) => [`${label}|${direction}`, perDirection]),
            ),
          ),
        ),
      );
      expect(answerLanguages).toEqual(
        Object.fromEntries(
          LANGUAGES.flatMap((language) =>
            labels.map((label) => [`${label}|${language}`, perDirection * 2]),
          ),
        ),
      );
    },
  );

  it('preserves constructed provenance, program labels, global article caps and split isolation', () => {
    const development = new Set(
      spec.cases
        .filter((item) => item.split === 'development')
        .map((item) => item.evalCase.metadata?.['group']),
    );
    const holdout = spec.cases
      .filter((item) => item.split === 'holdout')
      .map((item) => item.evalCase.metadata?.['group']);
    expect(holdout.some((group) => development.has(group))).toBe(false);
    const capped = spec.cases.map((item) => `${item.evalCase.metadata?.['group']}|${item.label}`);
    expect(new Set(capped).size).toBe(spec.cases.length);
    for (const item of spec.cases) {
      const metadata = item.evalCase.metadata;
      expect(metadata).toMatchObject({
        dataset: 'flores',
        revision: FLORES.revision,
        license: 'CC-BY-SA-4.0',
        constructed: true,
        datasetSplit: item.split === 'development' ? 'dev' : 'devtest',
        mapping: 'flores-response-language-constructed@1',
      });
      expect(item.rationale).toContain('not a reply');
      expect(item.label).toBe(
        metadata?.['requestLanguage'] === metadata?.['answerLanguage']
          ? 'matches_user'
          : 'mismatch',
      );
    }
  });

  it('refuses source article leakage and insufficient capacity instead of relaxing quotas', () => {
    expect(() =>
      floresFixture(DEV, { ...DEVTEST, rows: [...DEVTEST.rows, ...DEV.rows] }, 'rubric'),
    ).toThrow('both dev and devtest');
    expect(() =>
      floresFixture({ ...DEV, rows: DEV.rows.slice(0, 3) }, DEVTEST, 'rubric'),
    ).toThrow();
  });
});
