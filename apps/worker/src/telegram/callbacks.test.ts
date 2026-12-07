import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CALLBACK_DATA_BYTES,
  assertValidCallbackDataLength,
  buildNextInlineKeyboard,
  callbackActionToEventKey,
  decodeCallbackData,
  decodeInteractiveCallbackData,
  encodeCallbackData,
  encodeInteractiveCallbackData,
  type CallbackAction,
  type InteractiveCallbackAction
} from "./callbacks.js";

const SAMPLE_PLAN_ID = "a1b2c3d4-e5f6-4789-abcd-0123456789ef";
const SAMPLE_PLAN_ID_UPPER = "A1B2C3D4-E5F6-4789-ABCD-0123456789EF";

describe("Telegram Compact Callbacks & Progressive Inline Keyboards (US-008)", () => {
  it("round-trips all callback actions with canonical UUIDs and compact wire lengths <= 64 bytes", () => {
    const actions: CallbackAction[] = [
      { type: "departed", planId: SAMPLE_PLAN_ID_UPPER },
      { type: "skipped", planId: SAMPLE_PLAN_ID },
      { type: "arrived", planId: SAMPLE_PLAN_ID },
      { type: "boarded", planId: SAMPLE_PLAN_ID, seq: 2 },
      { type: "alighted", planId: SAMPLE_PLAN_ID, seq: 12 }
    ];

    const expectedWire = [
      "t:a1b2c3d4e5f64789abcd0123456789ef:dep",
      "t:a1b2c3d4e5f64789abcd0123456789ef:skp",
      "t:a1b2c3d4e5f64789abcd0123456789ef:arr",
      "t:a1b2c3d4e5f64789abcd0123456789ef:b:2",
      "t:a1b2c3d4e5f64789abcd0123456789ef:a:12"
    ];

    const expectedEventKeys = [
      "departed",
      "skipped",
      "arrived",
      "boarded:2",
      "alighted:12"
    ];

    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i]!;
      const encoded = encodeCallbackData(action);
      assert.equal(encoded, expectedWire[i]);
      assert.ok(
        Buffer.byteLength(encoded, "utf8") <= MAX_CALLBACK_DATA_BYTES,
        `Callback exceeded 64 bytes: ${encoded}`
      );

      const decoded = decodeCallbackData(encoded);
      assert.deepEqual(decoded, { ...action, planId: SAMPLE_PLAN_ID });
      assert.equal(callbackActionToEventKey(decoded!), expectedEventKeys[i]);
    }
  });

  it("enforces strict <= 64 UTF-8 byte limit and rejects invalid callback payloads", () => {
    assert.equal(assertValidCallbackDataLength("a".repeat(64)).length, 64);
    assert.throws(() => assertValidCallbackDataLength(""), RangeError);
    assert.throws(() => assertValidCallbackDataLength("a".repeat(65)), RangeError);
    // Multi-byte UTF-8: 33 characters of 'á' (2 bytes each) = 66 UTF-8 bytes > 64
    assert.throws(() => assertValidCallbackDataLength("\u00e1".repeat(33)), RangeError);

    // Invalid encode inputs
    assert.throws(
      () => encodeCallbackData({ type: "departed", planId: "not-a-uuid" }),
      RangeError
    );
    assert.throws(
      () => encodeCallbackData({ type: "boarded", planId: SAMPLE_PLAN_ID, seq: 0 }),
      RangeError
    );
    assert.throws(
      () => encodeCallbackData({ type: "alighted", planId: SAMPLE_PLAN_ID, seq: 1000 }),
      RangeError
    );

    // Invalid decode inputs
    assert.equal(decodeCallbackData(""), null);
    assert.equal(decodeCallbackData("x".repeat(65)), null);
    assert.equal(decodeCallbackData("x:a1b2c3d4e5f64789abcd0123456789ef:dep"), null);
    assert.equal(decodeCallbackData("t:not32hex:dep"), null);
    assert.equal(decodeCallbackData("t:a1b2c3d4e5f64789abcd0123456789ef:unknown"), null);
    assert.equal(decodeCallbackData("t:a1b2c3d4e5f64789abcd0123456789ef:b:0"), null);
    assert.equal(decodeCallbackData("t:a1b2c3d4e5f64789abcd0123456789ef:a:abc"), null);
  });

  it("progresses inline keyboard through 1-leg commute lifecycle and clears on arrived/skipped", () => {
    const legs = [{ seq: 2, label: "B11" }];

    // Initial state
    const kb0 = buildNextInlineKeyboard(SAMPLE_PLAN_ID, legs, []);
    assert.deepEqual(
      kb0.inline_keyboard.map((row) => row.map((b) => b.text)),
      [["Left Home", "Skip Today"]]
    );
    assert.deepEqual(
      kb0.inline_keyboard[0]!.map((b) => decodeCallbackData(b.callback_data)),
      [
        { type: "departed", planId: SAMPLE_PLAN_ID },
        { type: "skipped", planId: SAMPLE_PLAN_ID }
      ]
    );

    // After departed
    const kb1 = buildNextInlineKeyboard(SAMPLE_PLAN_ID, legs, ["departed"]);
    assert.deepEqual(
      kb1.inline_keyboard.map((row) => row.map((b) => b.text)),
      [["Boarded B11", "Skip Today"]]
    );
    assert.deepEqual(decodeCallbackData(kb1.inline_keyboard[0]![0]!.callback_data), {
      type: "boarded",
      planId: SAMPLE_PLAN_ID,
      seq: 2
    });

    // After boarded:2
    const kb2 = buildNextInlineKeyboard(SAMPLE_PLAN_ID, legs, ["departed", "boarded:2"]);
    assert.deepEqual(
      kb2.inline_keyboard.map((row) => row.map((b) => b.text)),
      [["Off B11"]]
    );
    assert.deepEqual(decodeCallbackData(kb2.inline_keyboard[0]![0]!.callback_data), {
      type: "alighted",
      planId: SAMPLE_PLAN_ID,
      seq: 2
    });

    // After alighted:2
    const kb3 = buildNextInlineKeyboard(SAMPLE_PLAN_ID, legs, [
      "departed",
      "boarded:2",
      "alighted:2"
    ]);
    assert.deepEqual(
      kb3.inline_keyboard.map((row) => row.map((b) => b.text)),
      [["Arrived"]]
    );

    // Terminal state: arrived
    const kbArrived = buildNextInlineKeyboard(SAMPLE_PLAN_ID, legs, [
      "departed",
      "boarded:2",
      "alighted:2",
      "arrived"
    ]);
    assert.deepEqual(kbArrived.inline_keyboard, []);

    // Terminal state: skipped
    const kbSkipped = buildNextInlineKeyboard(SAMPLE_PLAN_ID, legs, ["departed", "skipped"]);
    assert.deepEqual(kbSkipped.inline_keyboard, []);
  });

  it("progresses inline keyboard through 2-leg commute with every button <= 64 UTF-8 bytes", () => {
    const legs = [
      { seq: 4, label: "HK635" },
      { seq: 2, label: "B11" }
    ];

    const stages: Array<{ recorded: string[]; expectedButtons: string[][] }> = [
      { recorded: [], expectedButtons: [["Left Home", "Skip Today"]] },
      { recorded: ["departed"], expectedButtons: [["Boarded B11", "Skip Today"]] },
      { recorded: ["departed", "boarded:2"], expectedButtons: [["Off B11"]] },
      {
        recorded: ["departed", "boarded:2", "alighted:2"],
        expectedButtons: [["Boarded HK635"]]
      },
      {
        recorded: ["departed", "boarded:2", "alighted:2", "boarded:4"],
        expectedButtons: [["Off HK635"]]
      },
      {
        recorded: ["departed", "boarded:2", "alighted:2", "boarded:4", "alighted:4"],
        expectedButtons: [["Arrived"]]
      },
      {
        recorded: [
          "departed",
          "boarded:2",
          "alighted:2",
          "boarded:4",
          "alighted:4",
          "arrived"
        ],
        expectedButtons: []
      }
    ];

    for (const stage of stages) {
      const kb = buildNextInlineKeyboard(SAMPLE_PLAN_ID, legs, stage.recorded);
      assert.deepEqual(
        kb.inline_keyboard.map((row) => row.map((b) => b.text)),
        stage.expectedButtons
      );
      for (const row of kb.inline_keyboard) {
        for (const btn of row) {
          assert.ok(Buffer.byteLength(btn.callback_data, "utf8") <= MAX_CALLBACK_DATA_BYTES);
        }
      }
    }
  });

  it("round-trips US-015 interactive menu and commute callbacks within 64 UTF-8 bytes", () => {
    const actions: InteractiveCallbackAction[] = [
      { type: "menu_hoy" },
      { type: "menu_rutas" },
      { type: "commute_toggle", commuteId: SAMPLE_PLAN_ID_UPPER },
      { type: "commute_adjust_arrival", commuteId: SAMPLE_PLAN_ID, deltaMin: -15 },
      { type: "commute_adjust_arrival", commuteId: SAMPLE_PLAN_ID, deltaMin: 15 },
      { type: "commute_plan", commuteId: SAMPLE_PLAN_ID }
    ];

    const expectedWire = [
      "menu:hoy",
      "menu:rutas",
      "cm:tgl:a1b2c3d4e5f64789abcd0123456789ef",
      "cm:adj:a1b2c3d4e5f64789abcd0123456789ef:-15",
      "cm:adj:a1b2c3d4e5f64789abcd0123456789ef:+15",
      "cm:plan:a1b2c3d4e5f64789abcd0123456789ef"
    ];

    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i]!;
      const encoded = encodeInteractiveCallbackData(action);
      assert.equal(encoded, expectedWire[i]);
      assert.ok(Buffer.byteLength(encoded, "utf8") <= MAX_CALLBACK_DATA_BYTES);

      const decoded = decodeInteractiveCallbackData(encoded);
      const expectedDecoded =
        "commuteId" in action ? { ...action, commuteId: SAMPLE_PLAN_ID } : action;
      assert.deepEqual(decoded, expectedDecoded);
    }

    // Also accepts canonical hyphenated UUID and unsigned positive delta
    assert.deepEqual(decodeInteractiveCallbackData(`cm:tgl:${SAMPLE_PLAN_ID}`), {
      type: "commute_toggle",
      commuteId: SAMPLE_PLAN_ID
    });
    assert.deepEqual(decodeInteractiveCallbackData(`cm:adj:${SAMPLE_PLAN_ID}:15`), {
      type: "commute_adjust_arrival",
      commuteId: SAMPLE_PLAN_ID,
      deltaMin: 15
    });
    assert.deepEqual(decodeInteractiveCallbackData(`cm:plan:${SAMPLE_PLAN_ID}`), {
      type: "commute_plan",
      commuteId: SAMPLE_PLAN_ID
    });

    // Rejects invalid interactive callback inputs without conflicting with check-in callbacks
    assert.equal(decodeInteractiveCallbackData(""), null);
    assert.equal(decodeInteractiveCallbackData("menu:unknown"), null);
    assert.equal(decodeInteractiveCallbackData("cm:tgl:not-a-uuid"), null);
    assert.equal(decodeInteractiveCallbackData(`cm:adj:${SAMPLE_PLAN_ID}:0`), null);
    assert.equal(decodeInteractiveCallbackData(`cm:adj:${SAMPLE_PLAN_ID}:999`), null);
    assert.equal(
      decodeInteractiveCallbackData(encodeCallbackData({ type: "departed", planId: SAMPLE_PLAN_ID })),
      null
    );
    assert.throws(
      () =>
        encodeInteractiveCallbackData({
          type: "commute_adjust_arrival",
          commuteId: SAMPLE_PLAN_ID,
          deltaMin: 0
        }),
      RangeError
    );
  });

  it("round-trips US-016 /notif menu and inline alert-timing callbacks within 64 UTF-8 bytes", () => {
    const actions: InteractiveCallbackAction[] = [
      { type: "menu_notif" },
      { type: "commute_adjust_alert_lead", commuteId: SAMPLE_PLAN_ID_UPPER, deltaMin: -5 },
      { type: "commute_adjust_alert_lead", commuteId: SAMPLE_PLAN_ID, deltaMin: 5 },
      { type: "commute_reset_alert_auto", commuteId: SAMPLE_PLAN_ID_UPPER }
    ];

    const expectedWire = [
      "menu:notif",
      "cm:nadj:a1b2c3d4e5f64789abcd0123456789ef:-5",
      "cm:nadj:a1b2c3d4e5f64789abcd0123456789ef:+5",
      "cm:nauto:a1b2c3d4e5f64789abcd0123456789ef"
    ];

    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i]!;
      const encoded = encodeInteractiveCallbackData(action);
      assert.equal(encoded, expectedWire[i]);
      assert.ok(Buffer.byteLength(encoded, "utf8") <= MAX_CALLBACK_DATA_BYTES);

      const decoded = decodeInteractiveCallbackData(encoded);
      const expectedDecoded =
        "commuteId" in action ? { ...action, commuteId: SAMPLE_PLAN_ID } : action;
      assert.deepEqual(decoded, expectedDecoded);
    }

    assert.deepEqual(decodeInteractiveCallbackData(`cm:nadj:${SAMPLE_PLAN_ID}:5`), {
      type: "commute_adjust_alert_lead",
      commuteId: SAMPLE_PLAN_ID,
      deltaMin: 5
    });
    assert.deepEqual(decodeInteractiveCallbackData(`cm:nauto:${SAMPLE_PLAN_ID}`), {
      type: "commute_reset_alert_auto",
      commuteId: SAMPLE_PLAN_ID
    });

    assert.equal(decodeInteractiveCallbackData(`cm:nadj:${SAMPLE_PLAN_ID}:0`), null);
    assert.equal(decodeInteractiveCallbackData(`cm:nadj:${SAMPLE_PLAN_ID}:999`), null);
    assert.equal(decodeInteractiveCallbackData(`cm:nauto:not-a-uuid`), null);
  });

  it("round-trips US-020 /llegada menu and Forward ETA callbacks within 64 UTF-8 bytes", () => {
    const actions: InteractiveCallbackAction[] = [
      { type: "menu_llegada" },
      { type: "commute_eta", commuteId: SAMPLE_PLAN_ID_UPPER, departureSec: null },
      { type: "commute_eta", commuteId: SAMPLE_PLAN_ID, departureSec: 17 * 3600 + 30 * 60 },
      { type: "commute_eta", commuteId: SAMPLE_PLAN_ID, departureSec: 0 }
    ];

    const expectedWire = [
      "menu:llegada",
      "cm:eta:a1b2c3d4e5f64789abcd0123456789ef:now",
      "cm:eta:a1b2c3d4e5f64789abcd0123456789ef:1730",
      "cm:eta:a1b2c3d4e5f64789abcd0123456789ef:0000"
    ];

    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i]!;
      const encoded = encodeInteractiveCallbackData(action);
      assert.equal(encoded, expectedWire[i]);
      assert.ok(Buffer.byteLength(encoded, "utf8") <= MAX_CALLBACK_DATA_BYTES);

      const decoded = decodeInteractiveCallbackData(encoded);
      const expectedDecoded =
        "commuteId" in action ? { ...action, commuteId: SAMPLE_PLAN_ID } : action;
      assert.deepEqual(decoded, expectedDecoded);
    }

    // Accepts canonical UUID form as well
    assert.deepEqual(decodeInteractiveCallbackData(`cm:eta:${SAMPLE_PLAN_ID}:now`), {
      type: "commute_eta",
      commuteId: SAMPLE_PLAN_ID,
      departureSec: null
    });
    assert.deepEqual(decodeInteractiveCallbackData(`cm:eta:${SAMPLE_PLAN_ID}:0745`), {
      type: "commute_eta",
      commuteId: SAMPLE_PLAN_ID,
      departureSec: 7 * 3600 + 45 * 60
    });

    // Rejects invalid time tokens
    assert.equal(decodeInteractiveCallbackData(`cm:eta:${SAMPLE_PLAN_ID}:2500`), null);
    assert.equal(decodeInteractiveCallbackData(`cm:eta:${SAMPLE_PLAN_ID}:1760`), null);
    assert.equal(decodeInteractiveCallbackData(`cm:eta:${SAMPLE_PLAN_ID}:abc`), null);
    assert.equal(decodeInteractiveCallbackData("cm:eta:not-a-uuid:now"), null);
  });
});
