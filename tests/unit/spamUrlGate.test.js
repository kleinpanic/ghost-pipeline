"use strict";
/**
 * Regression: the preflight spam gate must evaluate the RAW message text.
 *
 * runPreflight() sanitizes the inbound text before the spam check (sanitizeMessageText
 * strips URLs), but isLikelySpam()'s rule 3 ("URL in message from unknown sender")
 * looks for a URL in the text it is given. Passing the sanitized text made that rule
 * unreachable from the only production call site: a link message from an unknown
 * number was routed to the unknown-contact approval card instead of being dropped
 * as spam (and auto-denied).
 */

const fs   = require("fs");
const path = require("path");
const os   = require("os");

// Isolate all file I/O to a temp HOME before requiring ghost.js.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ghost-spamurl-test-"));
process.env.HOME = tmpHome;
const ghostWsDir = path.join(tmpHome, ".openclaw", "workspace-ghost");
const dataDir    = path.join(tmpHome, ".openclaw", "data");
fs.mkdirSync(path.join(ghostWsDir, "governance"), { recursive: true });
fs.mkdirSync(path.join(ghostWsDir, "memory", "contacts"), { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(
  path.join(ghostWsDir, "governance", "CONTACTS.md"),
  [
    "# Test Contacts",
    "<!-- CONTACT_ALLOWLIST_START -->",
    "- Test User | +15551234567 | ask | friend | Test User",
    "<!-- CONTACT_ALLOWLIST_END -->",
  ].join("\n") + "\n"
);

// Discord posts go through curl/spawn — keep the test hermetic.
jest.mock("child_process", () => {
  const { EventEmitter } = require("events");
  const actual = jest.requireActual("child_process");
  const createChild = (stdoutData = "{}") => {
    const child    = new EventEmitter();
    child.stdout   = new EventEmitter();
    child.stderr   = new EventEmitter();
    child.stdin    = { write: () => {}, end: () => {} };
    process.nextTick(() => {
      child.stdout.emit("data", stdoutData);
      child.emit("close", 0);
    });
    return child;
  };
  return {
    ...actual,
    spawn:    jest.fn(() => createChild()),
    execFile: jest.fn((bin, args, opts, cb) => process.nextTick(() => cb(null, "{}", ""))),
  };
});

const ghost = require("../../src/ghost");

// The unknown-contact alert path must not block the test: approvals stay pending.
ghost.setTransport({
  imsgRequest:     async () => ({ messages: [] }),
  sendIMessage:    async () => ({ ok: true }),
  requestApproval: () => new Promise(() => {}),
});

const UNKNOWN_PHONE = "+15558880000";

describe("preflight spam gate sees raw message text", () => {
  test("unknown sender with a link → reason=spam (url_from_unknown), not unknown_contact", async () => {
    const result = await ghost.runPreflight(
      UNKNOWN_PHONE,
      "look at this http://spam.example/deal",
      `iMessage;-;${UNKNOWN_PHONE}`,
      { dateCreated: Date.now() }
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("spam");
  });

  test("unknown sender with a link is auto-denied through handleInboundMessage", async () => {
    const result = await ghost.handleInboundMessage({
      handle: { address: UNKNOWN_PHONE },
      chatGuid: `iMessage;-;${UNKNOWN_PHONE}`,
      text: "check out this link http://spam.example/other",
      dateCreated: Date.now(),
      isGroup: false,
      isReaction: false,
    });
    expect(result.ok).toBe(true);
    expect(result.action).toBe("drop");
    expect(result.reason).toBe("auto_deny_spam");
    // The number must now be on the denylist.
    expect(ghost.isDenied(UNKNOWN_PHONE)).toBe(true);
  });
});
