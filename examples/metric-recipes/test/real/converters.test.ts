import { describe, expect, it } from 'vitest';
import {
  answerRecall,
  looksEnglish,
  msmarcoCase,
  msmarcoFixture,
  msmarcoPool,
  msmarcoRows,
} from '../../real/msmarco.ts';
import {
  capPerQuestion,
  type Duel,
  duelsOf,
  ITEMS_PER_QUESTION,
  mtbenchCandidates,
  mtbenchCase,
  mtbenchFixture,
  unanimousOf,
} from '../../real/mtbench.ts';
import {
  coverageCandidates,
  coverageCase,
  HOPS,
  musiqueRows,
  musiqueTwins,
  sufficiencyCandidates,
} from '../../real/musique.ts';
import { parseCsv } from '../../real/shared/csv.ts';
import { buildFixture } from '../../real/shared/fixture.ts';
import { squadCandidates, squadRows } from '../../real/squad.ts';
import { evenly, perStratum } from '../../real/strata.ts';
import { sufficiencyConverter, sufficiencyFixture } from '../../real/sufficiency.ts';
import { contradictCandidates, contradictRows, KINDS } from '../../real/wikicontradict.ts';
import { answerCandidates, wikievalRows } from '../../real/wikieval.ts';

const ENGLISH = 'the cat and the dog are in the house, it is for this test of the list as it was';

describe('strata', () => {
  it('shares a total in equal parts, the first strata taking the rest', () => {
    expect(evenly(7, ['a', 'b', 'c'])).toEqual({ a: 3, b: 2, c: 2 });
    expect(() => evenly(3, [])).toThrow(RangeError);
  });

  it('gives each label the same part of each stratum', () => {
    expect(perStratum({ x: 3, y: 3 }, ['a', 'b'])).toEqual({
      'x|a': 2,
      'x|b': 1,
      'y|a': 2,
      'y|b': 1,
    });
  });
});

describe('WikiContradict', () => {
  const csv = (rows: string[][]) =>
    rows
      .map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(','))
      .join('\r\n');
  const header = [
    'question_ID',
    'question',
    'context1',
    'context2',
    'answer1',
    'answer2',
    'contradictType',
    'samepassage',
    'WikipediaArticleTitle',
    'url',
  ];

  it('reads quoted fields with commas, quotes and line breaks, and a byte order mark', () => {
    expect(parseCsv('\uFEFFa,"b,1","c ""q""\nd"\r\n,x,\n')).toEqual([
      ['a', 'b,1', 'c "q"\nd'],
      ['', 'x', ''],
    ]);
    expect(parseCsv('a,')).toEqual([['a', '']]);
    expect(() => parseCsv('a,"b"c')).toThrow(SyntaxError);
  });

  const page = 'https://en.wikipedia.org/wiki/Page';
  const same = [
    '1',
    'How many?',
    ' Same text. ',
    'Same text.',
    'four',
    'three',
    'Explicit',
    'Same',
    'Page',
    page,
  ];
  const different = [
    '2',
    'When?',
    'In 1911,[contradictory] it was.',
    'Then [contradictory] in 1890.',
    '1911',
    '1890',
    'Implicit (reasoning required)',
    'Different',
    'Page',
    page,
  ];

  it('strips the maintenance tag of a passage, and counts a repeated question once', () => {
    const rows = contradictRows(csv([header, same, different, same]));
    expect(rows.map(({ id, contexts, kind }) => [id, contexts, kind])).toEqual([
      ['1', ['Same text.'], 'explicit'],
      ['2', ['In 1911, it was.', 'Then in 1890.'], 'implicit'],
    ]);
  });

  it('gives no candidate to a page that contradicts itself, which has one passage', () => {
    const rows = contradictRows(csv([header, same, different]));
    expect(contradictCandidates(rows).map(({ id }) => id)).toEqual(['wikicontradict-2']);
  });

  it('refuses a conflict kind that it does not know and a repeated id with other fields', () => {
    const odd = ['1', 'q', 'a', 'b', 'x', 'y', 'Maybe', 'Same', 'P', 'https://u'];
    expect(() => contradictRows(csv([header, odd]))).toThrow(
      'contradictType must be Explicit or Implicit, got "Maybe"',
    );
    const [id, question, ...rest] = [
      '1',
      'q',
      'a',
      'b',
      'x',
      'y',
      'Explicit',
      'Different',
      'P',
      'https://u',
    ];
    expect(() =>
      contradictRows(
        csv([header, [String(id), String(question), ...rest], [String(id), 'other', ...rest]]),
      ),
    ).toThrow('two different rows');
  });

  it('reads samepassage, and stops where it and the text disagree, but on the known questions', () => {
    const row = (id: string, second: string, flag: string) => [
      id,
      'When?',
      'In 1911.',
      second,
      '1911',
      '1890',
      'Explicit',
      flag,
      'Page',
      page,
    ];
    // 164 and 165 are `Same` with two texts that differ by a doubled space: they stay conflicts.
    expect(contradictRows(csv([header, row('164', 'In  1911.', 'Same')]))[0]?.contexts).toEqual([
      'In 1911.',
      'In  1911.',
    ]);
    for (const [id, second, flag] of [
      ['7', 'In 1911.', 'Different'],
      ['7', 'In 1890.', 'Same'],
      ['164', 'In 1911.', 'Same'],
      ['164', 'In 1890.', 'Different'],
    ] as const) {
      expect(() => contradictRows(csv([header, row(id, second, flag)])), `${id} ${flag}`).toThrow(
        `question ${id} has samepassage "${flag}"`,
      );
    }
  });
});

describe('SQuAD', () => {
  it('labels a question with a gold answer sufficient and one without insufficient, by article', () => {
    const rows = squadRows([
      {
        id: 'a',
        title: 'T1',
        context: ' Paragraph. ',
        question: 'Q1?',
        answers: { text: ['X'], answer_start: [0] },
      },
      {
        id: 'b',
        title: 'T1',
        context: 'Paragraph.',
        question: 'Q2?',
        answers: { text: [], answer_start: [] },
      },
    ]);
    const found = squadCandidates(rows);
    expect(found.map(({ id, label, group }) => [id, label, group])).toEqual([
      ['squad-a', 'sufficient', 'T1'],
      ['squad-b', 'insufficient', 'T1'],
    ]);
    expect(rows[0]?.context).toBe('Paragraph.');
  });
});

/**
 * A MuSiQue file with `count` questions, each with an answerable and an unanswerable twin. The first
 * step of each question in `knowledgeBase` is a triple of the knowledge base (`X >> country`).
 */
function musiqueText(count: number, knowledgeBase: readonly number[] = []): string {
  const lines: string[] = [];
  for (let at = 0; at < count; at += 1) {
    const hops = 2 + (at % 3);
    const support = [2, 7, 11, 15].slice(0, hops);
    const steps = Array.from({ length: hops }, (_, index) => {
      let question = `Who is #${index} of ${at}?`;
      if (index === 0) {
        question = knowledgeBase.includes(at) ? `Person ${at} >> country` : `Step one of ${at}?`;
      }
      return { question, answer: `Answer ${index + 1}` };
    });
    for (const answerable of [true, false]) {
      const kept = answerable ? support : support.slice(0, hops - 1);
      lines.push(
        JSON.stringify({
          id: `${hops}hop__${at}`,
          answerable,
          question: `Question ${at}?`,
          question_decomposition: steps,
          paragraphs: Array.from({ length: 20 }, (_, idx) => ({
            idx,
            title: `Title ${idx}`,
            paragraph_text: `Paragraph ${idx} of ${at} ${answerable ? 'a' : 'u'}.`,
            is_supporting: kept.includes(idx),
          })),
        }),
      );
    }
  }
  return lines.join('\n');
}

describe('MuSiQue', () => {
  const twins = musiqueTwins(musiqueRows(musiqueText(6)));

  it('shows the supporting paragraphs and 3 others, in the order of the file, with their titles', () => {
    const answerable = twins.find((twin) => twin.id === '2hop__0' && twin.answerable);
    expect(answerable?.sources).toHaveLength(5);
    expect(answerable?.sources).toContain('Title 2: Paragraph 2 of 0 a.');
    expect(answerable?.sources).toContain('Title 7: Paragraph 7 of 0 a.');
    const idx = answerable?.sources.map((text) => Number(/^Title (\d+):/.exec(text)?.[1])) ?? [];
    expect(idx).toEqual([...idx].sort((a, b) => a - b));
    const unanswerable = twins.find((twin) => twin.id === '2hop__0' && !twin.answerable);
    expect(unanswerable?.supporting).toBe(1);
    expect(unanswerable?.sources).toHaveLength(4);
  });

  it('writes the decomposition as numbered lines with each #k replaced by the answer of step k', () => {
    const [twin] = twins;
    expect(twin?.reference).toBe(
      '1. Step one of 0? => Answer 1\n2. Who is Answer 1 of 0? => Answer 2',
    );
  });

  it('refuses a twin that is missing and twins whose decompositions differ', () => {
    const lines = musiqueText(1).split('\n');
    expect(() => musiqueTwins(musiqueRows(lines[0] ?? ''))).toThrow('lacks its unanswerable twin');
    const changed = JSON.stringify({
      ...JSON.parse(lines[1] ?? ''),
      question_decomposition: [{ question: 'x', answer: 'y' }],
    });
    expect(() => musiqueTwins(musiqueRows(`${lines[0]}\n${changed}`))).toThrow(
      'different decompositions',
    );
  });

  it('makes a coverage case that passes for the answerable twin and fails for the other', () => {
    const found = coverageCandidates(twins).filter(({ group }) => group === '2hop__0');
    const cases = found.map(({ value }) => coverageCase(value, 'holdout', 'm@1'));
    expect(cases.map(({ label }) => label).sort()).toEqual([false, true]);
    expect(cases.find(({ label }) => label)?.evalCase.expected).toEqual({
      referenceAnswer: '1. Step one of 0? => Answer 1\n2. Who is Answer 1 of 0? => Answer 2',
    });
    const labels = coverageCandidates(twins).map(({ label }) => String(label).split('|')[0]);
    expect(new Set(labels)).toEqual(new Set(['pass', 'fail']));
    expect(HOPS).toEqual(['2-hop', '3-hop', '4-hop']);
  });

  it('gives no candidate to a question with a knowledge-base step, for either recipe', () => {
    const marked = musiqueTwins(musiqueRows(musiqueText(6, [1, 4])));
    const kb = new Set(marked.filter(({ knowledgeBase }) => knowledgeBase).map(({ id }) => id));
    expect(kb).toEqual(new Set(['3hop__1', '3hop__4']));
    for (const found of [coverageCandidates(marked), sufficiencyCandidates(marked)]) {
      const groups = new Set(found.map(({ group }) => group));
      expect(groups.has('3hop__1')).toBe(false);
      expect(groups.has('3hop__4')).toBe(false);
      expect(groups.has('2hop__0')).toBe(true);
    }
  });
});

/** SQuAD, MuSiQue and WikiContradict data that is large enough for the counts below. */
function sources(order: 1 | -1) {
  const squad = Array.from({ length: 12 * 8 }, (_, at) => ({
    id: `s${at}`,
    title: `Article ${at % 12}`,
    context: `Paragraph ${at}`,
    question: `Question ${at}?`,
    answers: at % 2 === 0 ? { text: ['X'], answer_start: [0] } : { text: [], answer_start: [] },
  }));
  const header =
    'question_ID,question,context1,context2,answer1,answer2,contradictType,samepassage,WikipediaArticleTitle,url\n';
  const contradict = Array.from({ length: 60 }, (_, at) =>
    [
      at,
      `Question ${at}?`,
      `First ${at}`,
      `Second ${at}`,
      'x',
      'y',
      at % 2 === 0 ? 'Explicit' : 'Implicit (reasoning required)',
      'Different',
      `P${at}`,
      `https://w/${Math.floor(at / 2)}`,
    ].join(','),
  );
  return {
    squad: squadRows(order === 1 ? squad : [...squad].reverse()),
    musique: musiqueTwins(musiqueRows(musiqueText(120))),
    contradict: contradictRows(
      header + (order === 1 ? contradict : [...contradict].reverse()).join('\n'),
    ),
  };
}

describe('the context-sufficiency fixture', () => {
  const counts = {
    squad: {
      development: { sufficient: 3, insufficient: 3 },
      holdout: { sufficient: 6, insufficient: 6 },
    },
    musique: {
      development: perStratum({ sufficient: 3, insufficient: 3 }, HOPS),
      holdout: perStratum({ sufficient: 6, insufficient: 6 }, HOPS),
    },
    wikicontradict: {
      development: perStratum({ conflicting: 8 }, KINDS),
      holdout: perStratum({ conflicting: 12 }, KINDS),
    },
  };

  it('has each label in the same number from the datasets that give it, and passes the real check', async () => {
    const spec = sufficiencyFixture(sources(1), 'rubric', counts);
    const by = (split: string) =>
      Object.entries(
        Object.groupBy(
          spec.cases.filter((item) => item.split === split),
          (item) => `${item.evalCase.metadata?.['dataset']}:${item.label}`,
        ),
      ).map(([key, items]) => [key, items?.length]);
    expect(by('development')).toEqual(
      expect.arrayContaining([
        ['squad:sufficient', 3],
        ['squad:insufficient', 3],
        ['wikicontradict:conflicting', 8],
      ]),
    );
    expect(by('holdout')).toEqual(
      expect.arrayContaining([
        ['musique:sufficient', 6],
        ['wikicontradict:conflicting', 12],
      ]),
    );
    const built = await buildFixture(sufficiencyConverter, spec);
    expect(built.name).toBe('context-sufficiency.v1.json');
  });

  it('gives the same bytes whatever the order of the input rows', async () => {
    const forward = await buildFixture(
      sufficiencyConverter,
      sufficiencyFixture(sources(1), 'rubric', counts),
    );
    const backward = await buildFixture(
      sufficiencyConverter,
      sufficiencyFixture(sources(-1), 'rubric', counts),
    );
    expect(backward.text).toBe(forward.text);
    expect(forward.sha256).toBe(backward.sha256);
  });
});

describe('MS MARCO', () => {
  it('measures the share of the content words of an answer that a passage holds', () => {
    expect(answerRecall('The year was 1998.', ['1998'])).toBe(1);
    expect(answerRecall('In 19980 it ended', ['1998'])).toBe(0);
    expect(answerRecall('He said: New York!', ['new   york'])).toBe(1);
    expect(
      answerRecall('Owensville is a village in Ohio', ['Owensville is in Clermont County, Ohio.']),
    ).toBe(0.5);
    expect(answerRecall('only red here', ['green', 'red'])).toBe(1);
    expect(answerRecall('anything', ['It is.'])).toBe(1);
  });

  it('keeps English text and drops another script or language', () => {
    expect(looksEnglish([ENGLISH])).toBe(true);
    expect(looksEnglish(['Это совсем не английский текст, здесь нет английских слов'])).toBe(false);
    expect(
      looksEnglish(['le chat et le chien sont dans la maison, ce test est pour la liste']),
    ).toBe(false);
  });

  /** A row of 10 passages, each with the text that `text` gives it. */
  const rowOf = (
    id: number,
    selected: number[],
    text: (at: number) => string,
    answers = ['Blue'],
  ): Record<string, unknown> => ({
    query: `query ${id} ${ENGLISH}`,
    query_id: id,
    query_type: 'DESCRIPTION',
    answers: answers.length > 0 ? answers : ['No Answer Present.'],
    passages: {
      is_selected: Array.from({ length: 10 }, (_, at) => (selected.includes(at) ? 1 : 0)),
      passage_text: Array.from({ length: 10 }, (_, at) => text(at)),
      url: [],
    },
  });
  /** The selected passages and the `rich` ones hold the answer; the others hold only filler words. */
  const row = (
    id: number,
    selected: number[],
    { answers = ['Blue'], rich = [] }: { answers?: string[]; rich?: number[] } = {},
  ) =>
    rowOf(
      id,
      selected,
      (at) =>
        `passage ${at} of ${id}: ${selected.includes(at) || rich.includes(at) ? 'Blue. ' : ''}${ENGLISH}`,
      answers,
    );

  it('makes one case of a row with one selected passage, first or at 2 to 5, among 4 of its other passages', () => {
    const table = Array.from({ length: 200 }, (_, at) => row(at + 1, [at % 10]));
    const { candidates, dropped } = msmarcoPool(msmarcoRows(table));
    expect(candidates).toHaveLength(200);
    expect(Object.values(dropped).every((count) => count === 0)).toBe(true);
    for (const { label, value } of candidates) {
      const { selected, position, passages, negatives } = value;
      expect(passages).toHaveLength(5);
      expect(passages[position - 1]).toBe(value.row.passages[selected]);
      expect(negatives).toHaveLength(4);
      expect(new Set(negatives).size).toBe(4);
      expect(negatives).toEqual([...negatives].sort((a, b) => a - b));
      expect(negatives).not.toContain(selected);
      const others = passages.filter((_, at) => at !== position - 1);
      expect(others).toEqual(negatives.map((at) => value.row.passages[at]));
      expect(String(label).split('|')[0]).toBe(position === 1 ? 'pass' : 'fail');
    }
    const positions = candidates.map(({ value }) => value.position);
    expect(new Set(positions)).toEqual(new Set([1, 2, 3, 4, 5]));
    const first = candidates[0]?.value;
    if (first === undefined) throw new Error('expected a case');
    const made = msmarcoCase(first, 'holdout');
    expect(made.evalCase.expected).toEqual({ referenceAnswer: 'Blue' });
    expect(made.evalCase.metadata).toMatchObject({
      selectedIndex: first.selected,
      negativeIndexes: first.negatives.join(','),
    });
  });

  it('takes a negative only from the unselected passages that hold under 30% of the answer words', () => {
    const four = msmarcoPool(msmarcoRows([row(1, [0], { rich: [1, 2, 3, 4, 5] })]));
    expect(four.candidates.map(({ value }) => value.negatives)).toEqual([[6, 7, 8, 9]]);
    const three = msmarcoPool(msmarcoRows([row(1, [0], { rich: [1, 2, 3, 4, 5, 6] })]));
    expect(three.candidates).toEqual([]);
    expect(three.dropped.fewerThanFourNegatives).toBe(1);
  });

  it('keeps a passage that holds 25% of the answer words as a negative, and not one that holds 50%', () => {
    const texts = [
      'blue sky green moon',
      ...Array.from({ length: 4 }, () => 'blue'),
      ...Array.from({ length: 5 }, () => 'blue sky'),
    ];
    const table = [rowOf(1, [0], (at) => `${texts[at]} ${ENGLISH}`, ['Blue sky green moon'])];
    const found = msmarcoPool(msmarcoRows(table)).candidates;
    expect(found.map(({ value }) => value.negatives)).toEqual([[1, 2, 3, 4]]);
  });

  it('holds a negative against every answer, not only the reference', () => {
    const texts = ['Blue', 'Red', 'Red', 'Red', 'Red', 'Red', 'x', 'x', 'x', 'x'];
    const table = [rowOf(1, [0], (at) => `${texts[at]} ${at} ${ENGLISH}`, ['Blue', 'Red'])];
    const found = msmarcoPool(msmarcoRows(table)).candidates;
    expect(found.map(({ value }) => value.negatives)).toEqual([[6, 7, 8, 9]]);
  });

  it('holds the selected passage against the reference only, which is the first answer', () => {
    const text = (at: number) => `${at === 0 ? 'Red' : 'x'} ${at} ${ENGLISH}`;
    const table = [rowOf(2, [0], text, ['Blue', 'Red'])];
    expect(msmarcoPool(msmarcoRows(table)).dropped.selectedLacksAnswer).toBe(1);
  });

  it('keeps a selected passage that holds 75% of the answer words, and not one that holds 50%', () => {
    const select = (id: number, held: string) =>
      rowOf(id, [0], (at) => `${at === 0 ? held : 'filler'} ${at} ${ENGLISH}`, [
        'Blue sky green moon',
      ]);
    const rows = msmarcoRows([select(1, 'blue sky green'), select(2, 'blue sky')]);
    const { candidates, dropped } = msmarcoPool(rows);
    expect(candidates.map(({ group }) => group)).toEqual(['1']);
    expect(dropped.selectedLacksAnswer).toBe(1);
  });

  const bad = [
    row(1, [], { answers: [] }),
    row(2, []),
    row(3, [1, 2]),
    rowOf(4, [1], (at) => `Green ${at} ${ENGLISH}`),
    row(5, [1], { rich: [0, 2, 3, 4, 5, 6] }),
    rowOf(6, [1], (at) => `${at === 1 ? 'Blue ' : ''}Это совсем не английский текст ${at}`),
    rowOf(7, [1], (at) => `${at === 1 ? 'Blue. ' : ''}${ENGLISH} ${'abc '.repeat(3000)}`),
  ];
  const good = Array.from({ length: 60 }, (_, at) => row(100 + at, [at % 10]));

  it('counts each dropped row once, for the first check that it fails', () => {
    const { candidates, dropped } = msmarcoPool(msmarcoRows([...bad, ...good]));
    expect(candidates).toHaveLength(60);
    expect(dropped).toEqual({
      noAnswer: 1,
      noSingleSelected: 2,
      selectedLacksAnswer: 1,
      fewerThanFourNegatives: 1,
      notEnglish: 1,
      tooLong: 1,
    });
  });

  it('writes the rows and the drops into the rules of the fixture', () => {
    const counts = {
      development: perStratum({ pass: 1, fail: 1 }, ['DESCRIPTION']),
      holdout: perStratum({ pass: 2, fail: 2 }, ['DESCRIPTION']),
    };
    const spec = msmarcoFixture(msmarcoRows([...bad, ...good]), 'rubric', counts);
    expect(spec.cases).toHaveLength(6);
    expect(spec.rules).toMatchObject({
      rows: bad.length + good.length,
      candidates: good.length,
      dropped: { noAnswer: 1, fewerThanFourNegatives: 1, selectedLacksAnswer: 1 },
    });
  });

  it('makes the same candidates whatever the order of the rows', () => {
    const key = (rows: Record<string, unknown>[]) =>
      msmarcoPool(msmarcoRows(rows))
        .candidates.map(({ id, value }) => [id, value.position, ...value.passages].join('|'))
        .sort();
    expect(key([...good].reverse())).toEqual(key(good));
  });
});

describe('MT-Bench', () => {
  const turns = (answer: string) => [
    { role: 'user', content: 'Question?' },
    { role: 'assistant', content: answer },
    { role: 'user', content: 'Again?' },
    { role: 'assistant', content: `${answer} again` },
  ];
  const vote = (question: number, a: string, b: string, winner: string, turn = 1) => ({
    question_id: question,
    model_a: a,
    model_b: b,
    winner,
    turn,
    conversation_a: turns(`answer of ${a}`),
    conversation_b: turns(`answer of ${b}`),
  });

  it('collects the votes of the first turn for each question and pair, whichever side a model had', () => {
    const duels = duelsOf([
      vote(1, 'x', 'y', 'model_a'),
      vote(1, 'y', 'x', 'model_a'),
      vote(1, 'x', 'y', 'tie'),
      vote(1, 'x', 'y', 'model_b', 2),
    ]);
    expect(duels).toHaveLength(1);
    expect(duels[0]?.models).toEqual(['x', 'y']);
    expect(duels[0]?.votes).toEqual(['x', 'y', 'tie']);
    expect(duels[0]?.answers).toEqual({ x: 'answer of x', y: 'answer of y' });
  });

  it('labels an item only when at least two votes are all alike', () => {
    expect(unanimousOf(['a', 'a'])).toBe('a');
    expect(unanimousOf(['tie', 'tie', 'tie'])).toBe('tie');
    expect(unanimousOf(['a', 'a', 'b'])).toBeUndefined();
    expect(unanimousOf(['a'])).toBeUndefined();
    expect(unanimousOf([])).toBeUndefined();
  });

  it('refuses a model with two different first answers to one question', () => {
    const other = { ...vote(1, 'x', 'z', 'tie'), conversation_a: turns('another answer of x') };
    expect(() => duelsOf([vote(1, 'x', 'y', 'tie'), other])).toThrow('two first answers');
  });

  it('labels by the choice of every vote, with the candidate fixed by a coin flip', () => {
    const items = mtbenchCandidates(
      duelsOf([
        vote(1, 'x', 'y', 'model_a'),
        vote(1, 'x', 'y', 'model_a'),
        vote(2, 'x', 'y', 'tie'),
        vote(2, 'x', 'y', 'tie'),
      ]),
    );
    const labels = new Map(items.map(({ id, label }) => [id, label]));
    expect(labels.get('mtbench-2-x-y')).toBe('tie');
    const [first] = items;
    const made = mtbenchCase(
      (first ?? items[0])?.value as NonNullable<typeof first>['value'],
      'holdout',
    );
    expect(['candidate', 'baseline']).toContain(made.label);
    expect(made.output).toHaveProperty('candidate');
  });

  it('drops an item with one vote or a vote that differs, a tie included', () => {
    const duels = duelsOf([
      vote(1, 'x', 'y', 'model_a'),
      vote(2, 'x', 'y', 'tie'),
      vote(3, 'x', 'y', 'model_a'),
      vote(3, 'x', 'y', 'model_b'),
      vote(3, 'x', 'y', 'tie'),
      vote(4, 'x', 'y', 'model_a'),
      vote(4, 'x', 'y', 'model_a'),
      vote(4, 'x', 'y', 'model_b'),
      vote(5, 'x', 'y', 'tie'),
      vote(5, 'x', 'y', 'tie'),
      vote(5, 'x', 'y', 'model_a'),
      vote(6, 'x', 'y', 'model_b'),
      vote(6, 'x', 'y', 'model_b'),
      vote(6, 'x', 'y', 'model_b'),
      vote(7, 'x', 'y', 'tie'),
      vote(7, 'x', 'y', 'tie'),
    ]);
    expect(mtbenchCandidates(duels).map(({ id }) => id)).toEqual([
      'mtbench-6-x-y',
      'mtbench-7-x-y',
    ]);
  });

  it('marks a tie in the metadata, and an item with a winner not', () => {
    const items = mtbenchCandidates(
      duelsOf([
        vote(1, 'x', 'y', 'model_a'),
        vote(1, 'x', 'y', 'model_a'),
        vote(2, 'x', 'y', 'tie'),
        vote(2, 'x', 'y', 'tie'),
      ]),
    );
    const flags = items.map(({ id, value }) => [
      id,
      mtbenchCase(value, 'holdout').evalCase.metadata?.['tie'],
    ]);
    expect(flags).toEqual([
      ['mtbench-1-x-y', false],
      ['mtbench-2-x-y', true],
    ]);
  });

  it('keeps at most 4 items of a question', () => {
    const duels: Duel[] = ['a', 'b', 'c', 'd', 'e', 'f'].flatMap((model, at) =>
      [`${model}1`, `${model}2`].map((other) => ({
        questionId: 1,
        models: [model, other] as const,
        request: 'q',
        answers: { [model]: 'one', [other]: 'two' },
        votes: at % 2 === 0 ? ['tie', 'tie'] : [model, model],
      })),
    );
    const kept = capPerQuestion(mtbenchCandidates(duels));
    expect(kept).toHaveLength(ITEMS_PER_QUESTION);
  });

  it('says in the rules that ties are reported apart, and flags every tie of the fixture', () => {
    const choices = ['a', 'b', 'tie'];
    const duels: Duel[] = Array.from({ length: 36 }, (_, at) => ({
      questionId: at,
      models: ['a', 'b'] as const,
      request: 'q',
      answers: { a: 'one', b: 'two' },
      votes: [choices[at % 3] ?? 'tie', choices[at % 3] ?? 'tie'],
    }));
    const counts = {
      development: { candidate: 1, baseline: 1, tie: 1 },
      holdout: { candidate: 2, baseline: 2, tie: 2 },
    };
    const spec = mtbenchFixture(duels, counts);
    expect(spec.cases).toHaveLength(9);
    expect(spec.rules).toMatchObject({ ties: expect.stringContaining('reported apart') });
    for (const { label, evalCase } of spec.cases) {
      expect(evalCase.metadata?.['tie']).toBe(label === 'tie');
    }
  });
});

describe('WikiEval', () => {
  const table = [
    {
      source: 'Page A',
      question: 'Question: What?',
      answer: 'Answer: Good.',
      poor_answer: 'Vague.',
      context_v1: [' Ideal. '],
      context_v2: ['Ideal.', 'Extra.'],
    },
    {
      source: 'Page B',
      question: 'Question: Why?',
      answer: 'Answer: Because.',
      poor_answer: 'Answer: Hm.',
      context_v1: ['Ideal B.'],
      context_v2: ['Ideal B.'],
    },
  ];

  it('strips the prefixes of the question and the answers, and leaves the contexts out', () => {
    const rows = wikievalRows(table);
    expect(rows[0]).toEqual({
      source: 'Page A',
      question: 'What?',
      answer: 'Good.',
      poorAnswer: 'Vague.',
    });
    expect(rows[1]?.poorAnswer).toBe('Hm.');
  });

  it('makes a pass and a fail from each page, for the answers only', () => {
    const rows = wikievalRows(table);
    expect(answerCandidates(rows).map(({ id, label }) => [id, label])).toEqual([
      ['wikieval-answer-Page A-good', 'pass'],
      ['wikieval-answer-Page A-bad', 'fail'],
      ['wikieval-answer-Page B-good', 'pass'],
      ['wikieval-answer-Page B-bad', 'fail'],
    ]);
  });

  it('refuses two rows of one page', () => {
    expect(() => wikievalRows([...table, ...table])).toThrow('different, nonblank source');
  });
});
