const path = require('node:path');
module.exports = {
  rootDir: path.resolve(__dirname, '../../../../..'),
  testMatch: ['<rootDir>/packages/studio/test/fixtures/test-form/jest.test.cjs'],
  transform: {},
  watchman: false,
};
