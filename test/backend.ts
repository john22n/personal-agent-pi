import { startStorage as startNode } from '../src/storage.ts';

export const startStorage = process.env.TEST_STORAGE === 'worker'
  ? (await import('./worker.ts')).startWorker
  : startNode;
