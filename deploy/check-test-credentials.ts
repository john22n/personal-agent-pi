import { compatibleOwnerToken } from '../test/benchmark-auth.ts';

const { TEST_STORAGE_TOKEN, BENCHMARK_STORAGE_TOKEN } = process.env;
if (!compatibleOwnerToken(TEST_STORAGE_TOKEN, BENCHMARK_STORAGE_TOKEN)) {
  throw new Error('Missing test owner token, reserved benchmark prefix or reused benchmark secret');
}
console.log('Test owner token is compatible with benchmark routing.');
