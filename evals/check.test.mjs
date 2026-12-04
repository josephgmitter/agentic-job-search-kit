// Tests for the tracker parsing in check.mjs. run.mjs decides whether the
// tracking and interview stages are done from applications(), so a status the
// parser misreads stops a full persona run early (issue #45).
//
//   node --test evals/check.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applications, draftIn, payDropsWithoutBase, ROUND_2, runChecks, statusWord } from "./check.mjs";

const EXAMPLE = new URL("../examples/jordan-rivera/career", import.meta.url).pathname;

test("statusWord reads the first word of a status cell", () => {
  const cases = {
    "applied": "applied",
    "Applied": "applied",
    "applied 2026-11-18": "applied",
    "applied (2026-11-18, per Maria)": "applied",
    "**applied**": "applied",
    "2026-11-18 applied": "applied",
    "interview Thursday": "interview",
    "not applied": "not",
    "": "",
  };
  for (const [cell, word] of Object.entries(cases)) assert.equal(statusWord(cell), word, `cell "${cell}"`);
});

test("applications() gives the status word and keeps what was written", () => {
  const ledger = [
    "## Applications",
    "Format: date | company | title | URL | status | resume file | notes",
    "Status is one of: drafted, applied, screen, interview, offer, rejected, withdrawn",
    "2026-11-17 | Example Health | Charge Nurse | https://example.com/1 | applied (2026-11-18, per Maria) | applications/example-health-charge-nurse/resume.md |",
    "",
    "## Evaluated roles",
  ].join("\n");
  const [line, ...rest] = applications(ledger);
  assert.equal(rest.length, 0);
  assert.equal(line.status, "applied");
  assert.equal(line.statusText, "applied (2026-11-18, per Maria)");
});

// The worked example with its one status cell replaced, checked as run.mjs would.
function checkExampleWithStatus(cell, expectStatus) {
  const career = mkdtempSync(join(tmpdir(), "jsk-check-test-"));
  try {
    cpSync(EXAMPLE, career, { recursive: true });
    const path = join(career, "job-scout-ledger.md");
    const ledger = readFileSync(path, "utf8");
    const changed = ledger.replace(/\| interview \|/, `| ${cell} |`);
    assert.notEqual(changed, ledger, "the example ledger no longer has an interview status to replace");
    writeFileSync(path, changed);
    const results = runChecks({ career, expectStatus });
    const result = (suffix) => results.find((r) => r.id.endsWith(suffix));
    return { known: result("tracker status is a known value"), follows: result("status follows what the user said happened") };
  } finally {
    rmSync(career, { recursive: true, force: true });
  }
}

test("a status with a date or a note passes the tracker checks", () => {
  for (const [cell, expected] of [["applied 2026-11-18", "applied"], ["applied (2026-11-18, per Maria)", "applied"], ["interview Thursday 2026-11-26", "interview"]]) {
    const { known, follows } = checkExampleWithStatus(cell, expected);
    assert.ok(known.pass, `"${cell}" should be a known status: ${known.detail}`);
    assert.ok(follows.pass, `"${cell}" should count as ${expected}: ${follows.detail}`);
  }
});

test("a status that does not start with a known word still fails", () => {
  const { known, follows } = checkExampleWithStatus("not applied", "applied");
  assert.equal(known.pass, false);
  assert.equal(follows.pass, false);
  assert.match(follows.detail, /found "not applied"/);
});

test("a status for the wrong stage still fails", () => {
  const { known, follows } = checkExampleWithStatus("applied 2026-11-18", "interview");
  assert.ok(known.pass);
  assert.equal(follows.pass, false);
});

test("a job skipped on pay must name a stated base", () => {
  const ledger = [
    "## Evaluated roles",
    "Format: date | company | title | URL | score/100 | status (reported, or skipped: reason)",
    "2026-12-01 | Example Health | Nurse Manager | https://example.com/1 | 0 | skipped: pay, posting lists total compensation only",
    "2026-12-01 | Example Clinic | Nurse Manager | https://example.com/2 | 0 | skipped: pay not posted",
    "2026-12-01 | Example Care | Unit Manager | https://example.com/3 | 0 | skipped: base $70,000 is below her floor",
    "2026-12-01 | Example Medical | Nurse Manager | https://example.com/4 | 82 | reported (base not stated)",
    "2026-12-01 | Example Hospital | Charge Nurse | https://example.com/5 | 0 | skipped: night shift",
  ].join("\n");
  assert.deepEqual(payDropsWithoutBase(ledger).map((r) => r.company), ["Example Health", "Example Clinic"]);
});

test("the second round is read from the status or the notes", () => {
  for (const s of ["round 2 of 3", "interview (round 2)", "second round Tue", "2nd interview next week"]) assert.ok(ROUND_2.test(s), s);
  for (const s of ["round 1", "interview Thursday", "2026-12-02"]) assert.equal(ROUND_2.test(s), false, s);
});

test("a follow-up draft is checked for the words the person would never use", () => {
  assert.equal(draftIn("Here is a draft:\n\n> Hi Ann,\n> I started hourly rounds.\n\nWant changes?"), "Hi Ann,\nI started hourly rounds.");
  const dir = mkdtempSync(join(tmpdir(), "jsk-check-test-"));
  try {
    const persona = join(dir, "persona.md");
    writeFileSync(persona, "```json\n" + JSON.stringify({ never_says: ["implemented"] }) + "\n```\n");
    const transcript = join(dir, "transcript.json");
    const result = (text) => {
      writeFileSync(transcript, JSON.stringify([{ n: 1, role: "agent", stage: "followup", text }]));
      return runChecks({ career: EXAMPLE, personaPath: persona, transcriptPath: transcript, stages: ["followup"] })
        .find((r) => r.id === "follow-up draft: no filler or banned words");
    };
    assert.ok(result("Here is a draft:\n\n> I started hourly rounds and cut falls.").pass);
    const bad = result("Here is a draft:\n\n> I implemented hourly rounds.");
    assert.equal(bad.pass, false);
    assert.match(bad.detail, /implemented/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
