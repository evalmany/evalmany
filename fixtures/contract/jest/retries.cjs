// A setup file for the run with Jest retries: Jest runs a failed test two more times, and the
// adapter must report the first result again, not run the case again.
jest.retryTimes(2);
