import type { EvalCase } from '@trialkit/core';

/** One category question, with the definitions of the categories that the prompt of `classify` has. */
const categoryOf = (ticket: string) =>
  [
    `Category of this support ticket: "${ticket}"`,
    'billing: a charge, a refund, an invoice, a price or a payment method.',
    'account: login, password, profile, team members or the plan.',
    'bug: an error, a crash or a wrong result in the app.',
    'other: praise, a feature request, a question about how to use the app, or anything else.',
    'Reply with the category only.',
  ].join('\n');

/** The refund rules of five clauses. Two questions ask which clause gives an amount. */
const POLICY = [
  'Refund rules of a file-sharing service (extract):',
  '4.1 Monthly plan: a refund is made within 7 days of the first payment, if the customer used less than 1 GB.',
  '4.2 Monthly plan: after 7 days, or after 1 GB of use, there is no refund. The plan runs to the end of its month.',
  '4.3 Yearly plan: a full refund is made within 30 days of the first payment, whatever the use.',
  '4.4 Yearly plan: after 30 days, the refund is the unused full months, minus a fee of 10% of the yearly price.',
  '4.5 When a customer upgrades from a monthly plan to a yearly plan, the yearly rules apply from the day of the upgrade, as if the yearly plan began that day.',
].join('\n');

/**
 * Easy and hard requests for a router, each with one exact answer: a word, a number of cents or a
 * clause number. The tag is the kind of the request: `rate` checks and `trialkit compare` give a
 * pass rate for each tag. All ten cases were written before any model answered one of them, and the
 * answers of the hard cases were worked out by hand and by a script.
 */
export const questions: EvalCase<string, string>[] = [
  // Easy: one line, one clear category.
  {
    id: 'invoice',
    input: categoryOf('Please send me an invoice for my last payment.'),
    expected: 'billing',
    tags: ['easy'],
  },
  {
    id: 'login',
    input: categoryOf('I cannot log in because I forgot my password.'),
    expected: 'account',
    tags: ['easy'],
  },
  {
    id: 'crash',
    input: categoryOf('The app crashes every time I open a PDF.'),
    expected: 'bug',
    tags: ['easy'],
  },
  {
    id: 'dark-mode',
    input: categoryOf('Can you add a dark mode to the app?'),
    expected: 'other',
    tags: ['easy'],
  },
  {
    id: 'praise',
    input: categoryOf('Thanks, the new search is really fast!'),
    expected: 'other',
    tags: ['easy'],
  },
  // Hard: a refund from three invoice lines, with a rule that needs care. The answer is in the
  // smallest unit of the currency, so that no format of a decimal number can make a right answer wrong.
  {
    id: 'refund-added-line',
    // Plan: 90.00 × 10 ÷ 30 = 30.00. Storage: it began on 11 June, so its period has 20 days and 10 of
    // them are unused: 20.00 × 10 ÷ 20 = 10.00. The setup fee is not refunded. Total: 40.00.
    input: [
      'Refund rule: when a customer cancels, each line of the invoice is refunded for its unused whole days: price × unused days ÷ days of the period of the line. A setup fee is not refunded.',
      'Invoice in EUR, 1 to 30 June:',
      '- Team plan, 1 to 30 June (30 days): 90.00',
      '- Extra storage, 11 to 30 June (20 days): 20.00',
      '- Setup fee: 40.00',
      'The customer cancels at the end of 20 June.',
      'How much is refunded? Reply with the amount in euro cents, digits only.',
    ].join('\n'),
    expected: '4000',
    tags: ['hard'],
  },
  {
    id: 'refund-currency',
    // Unused days: 22 of 31. Plan: 100.00 × 22 ÷ 31 = 70.9677… Support: 31.00 × 22 ÷ 31 = 22.00.
    // Total: 92.9677… USD × 0.91 = 84.6006… EUR, rounded down once: 84.60. (Rounding each line first gives 84.59.)
    input: [
      'Refund rule: when a customer cancels, each line of the invoice is refunded for its unused whole days: price × unused days ÷ days of the period. A setup fee is not refunded. The refund is paid in euros at 1 USD = 0.91 EUR, and rounded down to the cent once, on the total.',
      'Invoice in USD, 1 to 31 July (31 days):',
      '- Business plan, 4 seats × 25.00: 100.00',
      '- Priority support: 31.00',
      '- Setup fee: 50.00',
      'The customer cancels at the end of 9 July.',
      'How much is refunded? Reply with the amount in euro cents, digits only.',
    ].join('\n'),
    expected: '8460',
    tags: ['hard'],
  },
  {
    id: 'refund-credit',
    // Unused days: 18 of 30. Plan: net price 48.00 − 12.00 = 36.00, 36.00 × 18 ÷ 30 = 21.60.
    // Archive: 15.00 × 18 ÷ 30 = 9.00. The setup fee is not refunded. Total: 30.60.
    input: [
      'Refund rule: when a customer cancels, each line of the invoice is refunded for its unused whole days: net price × unused days ÷ days of the period. The net price is the price minus the credit that the invoice applied to the line. A setup fee is not refunded.',
      'Invoice in GBP, 1 to 30 April (30 days):',
      '- Team plan, 6 seats × 8.00: 48.00, credit applied: 12.00',
      '- Archive add-on: 15.00',
      '- Setup fee: 30.00',
      'The customer cancels at the end of 12 April.',
      'How much is refunded? Reply with the amount in pence, digits only.',
    ].join('\n'),
    expected: '3060',
    tags: ['hard'],
  },
  // Hard: the clause of a short policy that decides, when a date has to be counted.
  {
    id: 'clause-upgrade',
    // Clause 4.5 starts the yearly plan on 20 January. 15 February is day 26, so clause 4.3 gives a
    // full refund. (Counting from the first payment, on 2 January, gives day 44 and clause 4.4.)
    input: [
      POLICY,
      'A customer paid for a monthly plan on 2 January and upgraded to a yearly plan on 20 January. On 15 February she asks for a refund.',
      'Which clause gives the amount of her refund? Reply with the clause number only, for example 4.2.',
    ].join('\n'),
    expected: '4.3',
    tags: ['hard'],
  },
  {
    id: 'clause-month-days',
    // The yearly plan began on 5 April. 6 May is day 31, so clause 4.4 applies, not clause 4.3.
    input: [
      POLICY,
      'A customer paid for a monthly plan on 10 March and upgraded to a yearly plan on 5 April. On 6 May he asks for a refund.',
      'Which clause gives the amount of his refund? Reply with the clause number only, for example 4.2.',
    ].join('\n'),
    expected: '4.4',
    tags: ['hard'],
  },
];
