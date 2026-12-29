// The built client (global-setup.mjs). A test file that imports this without one has all its tests skipped.
import { beforeEach } from 'vitest';

export const BIN = process.env.AWM_CLIENT_BIN ?? '';
export const PROBE = process.env.AWM_CLIENT_PROBE ?? '';

if (!BIN || !PROBE) beforeEach((ctx) => ctx.skip());
