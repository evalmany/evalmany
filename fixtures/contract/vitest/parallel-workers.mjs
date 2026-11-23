import workers from '../parallel-workers.cjs';

// Enable the file-scoped rendezvous only for the parallel-files contract.
workers.enable();
