/**
 * Test-suite setup: a claim board of our own, before any test file runs.
 *
 * The board is not a fixture, it is a directory on the machine, and a process that
 * stamps it becomes the session the others stand down for. A test suite that built
 * bridges against the default board would therefore tell a live pi window on this
 * machine to leave its pippi alone -- for the few seconds the suite runs, which is
 * exactly the kind of thing a test should never do to the thing it is testing.
 *
 * Imported by `npm test` (package.json) so no test file has to remember, including
 * the ones that have not been written yet.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_PIPPI_CLAIM_DIR ??= mkdtempSync(join(tmpdir(), "pi-pippi-claims-test-"));
